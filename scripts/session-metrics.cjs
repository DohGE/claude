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
//        node session-metrics.cjs --since=<YYYY-MM-DD> [--project=<project path>] [--projects=<dir>]
//        [--out=<file>]   also written there; stdout always gets the JSON
//
// `--since` is the month's view in one call: every session whose transcript changed since that
// day and that ran a doh skill (of one project with `--project`), each with its skills and
// totals, and the same tables summed over all of them. The month of 2026-11-18..12-18 was
// measured by hand over 36 sessions and 1054 transcripts, with scripts written for the occasion.
//
// `--event=session-end` is the plugin's SessionEnd hook: a session in which a doh skill ran
// (lean-mode.cjs keeps that flag) leaves its numbers in `<cwd>/.claude/doh/metrics/` when doh keeps
// its run files in that folder, computed by a process of its own so the session's end waits for
// nothing. Every other session: nothing.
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
  const args = { transcript: '', session: '', projects: path.join(os.homedir(), '.claude', 'projects'), out: '', since: '', project: '', event: '' };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/) || [];
    if (m[1] === 'transcript') args.transcript = m[2];
    else if (m[1] === 'session') args.session = m[2];
    else if (m[1] === 'projects') args.projects = m[2];
    else if (m[1] === 'out') args.out = m[2];
    else if (m[1] === 'since') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(m[2]) || Number.isNaN(Date.parse(m[2]))) throw new Error('--since takes a date (--since=YYYY-MM-DD)');
      args.since = m[2];
    } else if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'event') args.event = m[2];
    else throw new Error(`Unknown argument ${arg} (expected --transcript=<file>, --session=<id> or --since=<YYYY-MM-DD>, [--project=<path>], [--projects=<dir>], [--out=<file>])`);
  }
  if (args.event && args.event !== 'session-end') throw new Error('--event takes session-end');
  if (!args.transcript && !args.session && !args.since && !args.event) throw new Error('--transcript=<session .jsonl>, --session=<id> or --since=<YYYY-MM-DD> is required');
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

// The folder Claude Code keeps a project's transcripts in: its path, every character that is
// no letter or digit turned into a dash.
const projectFolder = (project) => path.resolve(project).replace(/[^A-Za-z0-9]/g, '-');

// The doh skills a session ran, by the Skill tool's calls and the user's own slash commands.
function skillsOf(transcript) {
  let text = '';
  try {
    text = fs.readFileSync(transcript, 'utf8');
  } catch {
    return [];
  }
  const found = new Set();
  for (const m of text.matchAll(/"skill":\s*"doh:([A-Za-z]+)"|<command-name>\/doh:([A-Za-z]+)/g)) found.add(m[1] || m[2]);
  return [...found].sort();
}

const SUMMED = ['agents', 'turns', 'toolCalls', 'input', 'cacheRead', 'cacheWrite', 'output', 'toolErrors'];

function since({ since: day, projects, project = '' }) {
  const from = Date.parse(`${day}T00:00:00`);
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { /* no projects folder: no session */ }
  if (project) dirs = dirs.filter((name) => name.toLowerCase() === projectFolder(project).toLowerCase());
  const all = [];
  for (const name of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(projects, name)).filter((n) => n.endsWith('.jsonl'));
    } catch { /* unreadable: skipped */ }
    for (const file of files) {
      const transcript = path.join(projects, name, file);
      let changed = 0;
      try {
        changed = fs.statSync(transcript).mtimeMs;
      } catch { /* gone since the listing */ }
      if (changed < from) continue;
      const skills = skillsOf(transcript);
      if (skills.length) all.push({ project: name, skills, m: metrics(transcript) });
    }
  }
  all.sort((a, b) => String(a.m.from).localeCompare(String(b.m.from)));
  const totals = { sessions: all.length };
  for (const key of SUMMED) totals[key] = all.reduce((sum, x) => sum + (x.m.totals[key] || 0), 0);
  const groups = new Map();
  for (const x of all) {
    for (const a of x.m.byAgent) {
      const key = `${a.agent}|${a.model}|${a.effort}`;
      const g = groups.get(key) || { agent: a.agent, model: a.model, effort: a.effort, agents: 0, turns: 0, cacheRead: 0, cacheWrite: 0, output: 0, maxContext: 0, toolErrors: 0 };
      for (const k of ['agents', 'turns', 'cacheRead', 'cacheWrite', 'output', 'toolErrors']) g[k] += a[k] || 0;
      g.maxContext = Math.max(g.maxContext, a.maxContext || 0);
      if (a.withRefusedPart !== undefined) g.withRefusedPart = (g.withRefusedPart || 0) + a.withRefusedPart;
      groups.set(key, g);
    }
  }
  const merged = (key) => {
    const counts = new Map();
    for (const x of all) for (const { what, count } of x.m[key]) counts.set(what, (counts.get(what) || 0) + count);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([what, count]) => ({ count, what }));
  };
  const shell = {};
  for (const x of all) for (const [kind, count] of Object.entries(x.m.shell)) shell[kind] = (shell[kind] || 0) + count;
  return {
    since: day,
    sessions: all.map((x) => ({ session: x.m.session, project: x.project, skills: x.skills, from: x.m.from, to: x.m.to, totals: x.m.totals })),
    totals,
    byAgent: [...groups.values()].sort((a, b) => b.cacheRead - a.cacheRead),
    waiting: { turns: all.reduce((sum, x) => sum + x.m.waiting.turns, 0), tokensRead: all.reduce((sum, x) => sum + x.m.waiting.tokensRead, 0) },
    refusals: merged('refusals'),
    toolErrors: merged('toolErrors'),
    shell,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pad = (n) => String(n).padStart(2, '0');

// The SessionEnd hook's work: the path it wrote, null when the session is none of doh's.
function sessionEnd({ input, env = process.env, now = new Date() }) {
  try {
    const sid = input && input.session_id;
    if (typeof sid !== 'string' || !UUID.test(sid)) return null;
    const flags = env.DOH_LEAN_STATE_DIR || path.join(os.tmpdir(), 'claude-doh-lean');
    if (!fs.existsSync(path.join(flags, sid))) return null;
    const transcript = String((input && input.transcript_path) || '');
    const cwd = String((input && input.cwd) || '');
    if (!transcript || !cwd || !fs.existsSync(transcript)) return null;
    // Only where doh already keeps its run files: a session that ended in some other folder leaves
    // nothing behind there. The catch-all .gitignore of that folder is the reviews' own.
    const doh = path.join(cwd, '.claude', 'doh');
    if (!fs.existsSync(doh)) return null;
    try {
      require('../skills/codeReview/scripts/review-context.cjs').ensureDohGitignore(doh);
    } catch { /* best effort, as everywhere it is written */ }
    const dir = path.join(doh, 'metrics');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const file = path.join(dir, `${stamp}-${sid.slice(0, 8)}.json`);
    fs.writeFileSync(file, `${JSON.stringify(metrics(transcript), null, 2)}\n`, 'utf8');
    return file;
  } catch {
    return null;
  }
}

// The hook itself answers at once: the numbers of a long session take seconds to read, and a
// session's end must not wait for them. `--hook-input=<file>` is the detached half.
function hook() {
  const handed = process.argv.slice(2).map((arg) => arg.match(/^--hook-input=(.+)$/)).find(Boolean);
  if (handed) {
    try {
      sessionEnd({ input: JSON.parse(fs.readFileSync(handed[1], 'utf8')) });
    } catch { /* nothing to say to anybody */ }
    try {
      fs.rmSync(handed[1], { force: true });
    } catch { /* a leftover in the temp folder */ }
    return;
  }
  // All SessionEnd hooks of a session share 1.5 seconds (Claude Code's own limit), and stdin may
  // never reach EOF: the input is taken as soon as it parses (lean-mode.cjs readHookInput), and the
  // reading of the transcripts is a process of its own.
  require('./lean-mode.cjs').readHookInput(process.stdin, 700).then((input) => {
    try {
      if (!input || !UUID.test(String(input.session_id || ''))) return;
      const file = path.join(os.tmpdir(), `doh-session-end-${input.session_id}.json`);
      fs.writeFileSync(file, JSON.stringify(input), 'utf8');
      require('node:child_process').spawn(process.execPath, [__filename, '--event=session-end', `--hook-input=${file}`],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch { /* a hook that cannot read its input does nothing */ }
  }).finally(() => process.exit(0));
}

if (require.main === module && process.argv.slice(2).some((arg) => arg === '--event=session-end')) {
  hook();
} else if (require.main === module) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  const transcript = args.since ? '' : args.transcript || findTranscript(args.session, args.projects);
  if (!args.since && (!transcript || !fs.existsSync(transcript))) {
    process.stderr.write(`No transcript found for ${args.transcript || args.session}.\n`);
    process.exit(1);
  }
  const out = JSON.stringify(args.since ? since(args) : metrics(transcript), null, 2);
  if (args.out) fs.writeFileSync(args.out, `${out}\n`, 'utf8');
  process.stdout.write(`${out}\n`);
}

module.exports = { parseArgs, findTranscript, shellKind, refusalReasons, readTranscript, metrics, since, skillsOf, projectFolder, sessionEnd };
