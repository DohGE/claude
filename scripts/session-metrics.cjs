#!/usr/bin/env node
'use strict';

// What a doh run cost, read from the session's transcripts: the main conversation and every
// sub-agent under `<session>/subagents/` (their `agent-*.jsonl` and `.meta.json`).
//
// Four times in one month a finished run was measured by hand - "analyse this session and
// propose fixes" - each time with scripts written for the occasion, and three of those analyses
// ran inside the conversation they measured, re-reading its 580-820k tokens on every turn
// (2026-11-13, 11-16, 12-14). The numbers they looked for are always the same; this prints them.
//
// Usage: node session-metrics.cjs --transcript=<session .jsonl>            the file a hook's input names
//        node session-metrics.cjs --session=<session id> [--projects=<dir>] searched under ~/.claude/projects
//        [--out=<file>]   also written there; stdout always gets the JSON
//
// Output (JSON): `totals`, `byAgent` (one entry per agent type and model), `heaviest` (the ten
// conversations that read the most cache), `refusals` (codeReview's refused parts by reason),
// `waiting` (turns that only waited, and the tokens they read), `toolErrors` (by tool and first
// words) and `shell` (Bash calls by what they did). Tokens are the API's usage counts; a response
// split over several transcript lines is counted once.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseArgs(argv) {
  const args = { transcript: '', session: '', projects: path.join(os.homedir(), '.claude', 'projects'), out: '' };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/) || [];
    if (m[1] === 'transcript') args.transcript = m[2];
    else if (m[1] === 'session') args.session = m[2];
    else if (m[1] === 'projects') args.projects = m[2];
    else if (m[1] === 'out') args.out = m[2];
    else throw new Error(`Unknown argument ${arg} (expected --transcript=<file> or --session=<id>, [--projects=<dir>], [--out=<file>])`);
  }
  if (!args.transcript && !args.session) throw new Error('--transcript=<session .jsonl> or --session=<id> is required');
  return args;
}

// The main transcript of a session id, searched one level under the projects folder.
function findTranscript(session, projects) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(projects, e.name));
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(dir, `${session}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// What a Bash command did, by its first recognisable word - the groups a run's time is read by.
function shellKind(command) {
  const c = String(command || '').replace(/\\/g, '/');
  if (/wait-part\.cjs|wait-answer\.cjs/.test(c)) return 'wait';
  if (/\bsleep\s+\d|for\s+\w+\s+in\s+\$\(seq/.test(c)) return 'own wait loop';
  if (/checks\.cjs/.test(c)) return 'gate';
  if (/plugins\/cache\/[^ "]*\.cjs|\/skills\/[A-Za-z]+\/scripts\/[\w-]+\.cjs/.test(c)) return 'doh script';
  if (/\bjest\b|\bng (test|lint|build)\b|\beslint\b|\btsc\b|\bprettier\b/.test(c)) return 'hand-run test or lint';
  if (/<<-?\s*['"]?EOF|\bnode -e\b/.test(c)) return 'inline script';
  if (/\bcurl\b/.test(c)) return 'curl';
  if (/\bgit\b/.test(c)) return 'git';
  if (/(^|[;&|(]\s*)(sed|cat|head|tail|grep|rg|find|ls|wc)\b/.test(c)) return 'shell read';
  return 'other';
}

// The reason of one refused part: the text after its address, numbers and quotes levelled.
function refusalReasons(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*-\s+(.*)$/);
    if (!m) continue;
    out.push(m[1]
      .replace(/^[a-z0-9][a-z0-9-]*#[\d,#-]+:\s*/i, '')
      .replace(/\[szkic .*$/, '')
      .replace(/"[^"]*"/g, '"…"')
      .replace(/\d+/g, 'N')
      .trim()
      .slice(0, 80));
  }
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((x) => (x && x.text) || '').join('\n') : '';
}

// One transcript file → its numbers.
function readTranscript(file, meta = {}) {
  const r = {
    agent: meta.agentType || 'main', model: meta.model || '', effort: meta.effort || '', description: meta.description || '',
    turns: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, maxContext: 0, calls: 0, waitTurns: 0, waitTokens: 0,
    errors: [], refusals: [], shell: {}, first: null, last: null,
  };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return r;
  }
  const seen = new Set();
  const uses = new Map();
  const turnUses = new Map();
  const turnContext = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.timestamp) {
      if (!r.first) r.first = o.timestamp;
      r.last = o.timestamp;
    }
    const m = o.message;
    if (!m) continue;
    if (o.type === 'assistant') {
      if (m.id && !seen.has(m.id)) {
        seen.add(m.id);
        const u = m.usage || {};
        const context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        r.turns += 1;
        r.input += u.input_tokens || 0;
        r.cacheRead += u.cache_read_input_tokens || 0;
        r.cacheWrite += u.cache_creation_input_tokens || 0;
        r.output += u.output_tokens || 0;
        if (context > r.maxContext) r.maxContext = context;
        if (!r.model && m.model) r.model = m.model;
        turnUses.set(m.id, []);
        turnContext.set(m.id, context);
      }
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c.type !== 'tool_use') continue;
        r.calls += 1;
        const isShell = c.name === 'Bash' || c.name === 'PowerShell';
        const kind = isShell ? shellKind(c.input && c.input.command) : c.name;
        if (isShell) r.shell[kind] = (r.shell[kind] || 0) + 1;
        uses.set(c.id, c.name);
        if (turnUses.has(m.id)) turnUses.get(m.id).push(kind);
      }
    } else if (o.type === 'user' && Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c.type !== 'tool_result' || !c.is_error) continue;
        const body = textOf(c.content);
        if (/NIE została zapisana: nie przeszła kontroli formatu/.test(body)) r.refusals.push(...refusalReasons(body));
        r.errors.push(`${uses.get(c.tool_use_id) || '?'}: ${body.replace(/[A-Za-z]:[\\/][^\s'"`]+/g, '<path>').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 70)}`);
      }
    }
  }
  for (const [id, kinds] of turnUses) {
    if (kinds.length > 0 && kinds.every((kind) => kind === 'wait' || kind === 'own wait loop')) {
      r.waitTurns += 1;
      r.waitTokens += turnContext.get(id) || 0;
    }
  }
  return r;
}

const tally = (list) => {
  const counts = new Map();
  for (const item of list) counts.set(item, (counts.get(item) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([what, count]) => ({ count, what }));
};

function metrics(transcript) {
  const session = path.basename(transcript, '.jsonl');
  const subDir = path.join(path.dirname(transcript), session, 'subagents');
  const files = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(subDir);
  const runs = [readTranscript(transcript)];
  for (const file of files) {
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    } catch {}
    runs.push(readTranscript(file, { agentType: meta.agentType || 'sub-agent', model: meta.model, effort: meta.effort, description: meta.description }));
  }
  const sum = (list, key) => list.reduce((total, r) => total + r[key], 0);
  const groups = new Map();
  for (const r of runs) {
    const key = `${r.agent}|${r.model}|${r.effort}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const byAgent = [...groups.entries()].map(([key, list]) => {
    const [agent, model, effort] = key.split('|');
    const walkers = agent.endsWith('codereview-walker');
    return {
      agent, model, effort, agents: list.length, turns: sum(list, 'turns'), cacheRead: sum(list, 'cacheRead'), cacheWrite: sum(list, 'cacheWrite'),
      output: sum(list, 'output'), maxContext: Math.max(...list.map((r) => r.maxContext)), toolErrors: list.reduce((total, r) => total + r.errors.length, 0),
      ...(walkers ? { withRefusedPart: list.filter((r) => r.refusals.length > 0).length } : {}),
    };
  }).sort((a, b) => b.cacheRead - a.cacheRead);
  const shell = {};
  for (const r of runs) for (const [kind, count] of Object.entries(r.shell)) shell[kind] = (shell[kind] || 0) + count;
  const times = runs.flatMap((r) => [r.first, r.last]).filter(Boolean).sort();
  return {
    session,
    from: times[0] || null,
    to: times[times.length - 1] || null,
    totals: {
      agents: runs.length - 1, turns: sum(runs, 'turns'), toolCalls: sum(runs, 'calls'), input: sum(runs, 'input'), cacheRead: sum(runs, 'cacheRead'),
      cacheWrite: sum(runs, 'cacheWrite'), output: sum(runs, 'output'), toolErrors: runs.reduce((total, r) => total + r.errors.length, 0),
    },
    byAgent,
    heaviest: [...runs].sort((a, b) => b.cacheRead - a.cacheRead).slice(0, 10)
      .map((r) => ({ agent: r.agent, description: r.description, turns: r.turns, cacheRead: r.cacheRead, maxContext: r.maxContext })),
    waiting: { turns: sum(runs, 'waitTurns'), tokensRead: sum(runs, 'waitTokens') },
    refusals: tally(runs.flatMap((r) => r.refusals)).slice(0, 20),
    toolErrors: tally(runs.flatMap((r) => r.errors)).slice(0, 20),
    shell,
  };
}

if (require.main === module) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  const transcript = args.transcript || findTranscript(args.session, args.projects);
  if (!transcript || !fs.existsSync(transcript)) {
    process.stderr.write(`No transcript found for ${args.transcript || args.session}.\n`);
    process.exit(1);
  }
  const out = JSON.stringify(metrics(transcript), null, 2);
  if (args.out) fs.writeFileSync(args.out, `${out}\n`, 'utf8');
  process.stdout.write(`${out}\n`);
}

module.exports = { parseArgs, findTranscript, shellKind, refusalReasons, readTranscript, metrics };
