#!/usr/bin/env node
'use strict';

// What the user has already told the pipeline about the machine, kept where the scripts read it,
// so it is not asked again.
//
// On 2026-11-27 the user answered "/version will not answer, continue" to the prepare agent's
// backend question; at the regression five hours later the same URL blocked the run again and the
// orchestrator edited validation/plan.json by hand. The same backend was asked about in two runs,
// and which of two connected Chrome browsers to drive four times in one day. Two places:
//   - this run: the task's `validation/plan.json`, `backendsDown` - e2e-preflight.cjs and
//     regression.cjs no longer count those URLs as a reason to stop;
//   - every run of the project: `<project>/.claude/doh/environment.json` - the backends known not
//     to answer, and the Chrome browser the user picked, offered as the default next time.
//
// Usage:
//   node environment.cjs show --project=<main checkout> [--task-dir=<SESSION>/tasks/<id>]
//     → ENVIRONMENT {"backendsDown":[{"url","why","at"}…],"browser":{"deviceId","name","at"}|null}
//   node environment.cjs backend-down --url=<url> --why="<the user's words>" [--task-dir=<…>] [--project=<main checkout>]
//     → BACKEND_DOWN_RECORDED <url> (<where>)   --task-dir: this run; --project: every run of the project
//   node environment.cjs browser --project=<main checkout> --device-id=<id> [--name="<the user's name for it>"]
//     → BROWSER_RECORDED <id>
//   node environment.cjs forget --project=<main checkout> (--url=<url> | --browser)
//     → FORGOTTEN <what>
// A URL also covers every path below it: `http://host:8096` is known down for `http://host:8096/version`.

const fs = require('node:fs');
const path = require('node:path');

const COMMANDS = ['show', 'backend-down', 'browser', 'forget'];

function parseArgs(argv) {
  const args = { command: argv[0] || '', project: '', taskDir: '', url: '', why: '', deviceId: '', name: '', browser: false };
  if (!COMMANDS.includes(args.command)) throw new Error(`The first argument is one of ${COMMANDS.join(', ')}`);
  for (const arg of argv.slice(1)) {
    if (arg === '--browser') { args.browser = true; continue; }
    const m = arg.match(/^--([a-z-]+)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg}`);
    if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'task-dir') args.taskDir = m[2];
    else if (m[1] === 'url') args.url = m[2].trim();
    else if (m[1] === 'why') args.why = m[2].trim();
    else if (m[1] === 'device-id') args.deviceId = m[2].trim();
    else if (m[1] === 'name') args.name = m[2].trim();
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (args.command === 'show' && !args.project) throw new Error('show needs --project=<main checkout>');
  if (args.command === 'backend-down' && (!args.url || !args.why || !(args.taskDir || args.project))) {
    throw new Error('backend-down needs --url, --why and --task-dir (this run) or --project (every run), or both');
  }
  if (args.command === 'browser' && (!args.project || !args.deviceId)) throw new Error('browser needs --project and --device-id');
  if (args.command === 'forget' && (!args.project || (!args.url && !args.browser))) throw new Error('forget needs --project and --url=<url> or --browser');
  return args;
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
};

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const projectFile = (project) => path.join(project, '.claude', 'doh', 'environment.json');
const planFile = (taskDir) => path.join(taskDir, 'validation', 'plan.json');

// The origin and path of a URL, without a trailing slash: what two spellings of one URL share.
function normalUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(url || '').trim().replace(/\/+$/, '');
  }
}

const entries = (list) => (Array.isArray(list) ? list : []).filter((e) => e && typeof e.url === 'string' && e.url.trim());

// The backends the user said will not answer: this run's, then the project's.
function knownDown({ project = '', taskDir = '' } = {}) {
  const run = taskDir ? entries((readJson(planFile(taskDir)) || {}).backendsDown) : [];
  const all = project ? entries((readJson(projectFile(project)) || {}).backendsDown) : [];
  const seen = new Set();
  return [...run, ...all].filter((e) => !seen.has(normalUrl(e.url)) && seen.add(normalUrl(e.url)));
}

// The entry that covers `url`, or null.
function downEntry(url, known) {
  const probed = normalUrl(url);
  return known.find((e) => {
    const k = normalUrl(e.url);
    return probed === k || probed.startsWith(`${k}/`);
  }) || null;
}

function show({ project, taskDir }) {
  const browser = (readJson(projectFile(project)) || {}).browser;
  return { backendsDown: knownDown({ project, taskDir }), browser: browser && browser.deviceId ? browser : null };
}

const withEntry = (list, entry) => [...entries(list).filter((e) => normalUrl(e.url) !== normalUrl(entry.url)), entry];

function recordDown({ project, taskDir, url, why }, now = new Date()) {
  const entry = { url, why, at: now.toISOString() };
  const where = [];
  if (taskDir) {
    // The prepare agent writes the rest of the plan later: until then the plan holds this alone,
    // and validation-next.cjs reads such a plan as not written yet.
    const plan = readJson(planFile(taskDir)) || {};
    writeJson(planFile(taskDir), { ...plan, backendsDown: withEntry(plan.backendsDown, entry) });
    where.push('this run');
  }
  if (project) {
    const env = readJson(projectFile(project)) || {};
    writeJson(projectFile(project), { ...env, backendsDown: withEntry(env.backendsDown, entry) });
    where.push('every run of the project');
  }
  return `BACKEND_DOWN_RECORDED ${url} (${where.join(', ')})`;
}

function recordBrowser({ project, deviceId, name }, now = new Date()) {
  const env = readJson(projectFile(project)) || {};
  writeJson(projectFile(project), { ...env, browser: { deviceId, ...(name ? { name } : {}), at: now.toISOString() } });
  return `BROWSER_RECORDED ${deviceId}`;
}

function forget({ project, url, browser }) {
  const env = readJson(projectFile(project)) || {};
  if (browser) delete env.browser;
  if (url) env.backendsDown = entries(env.backendsDown).filter((e) => normalUrl(e.url) !== normalUrl(url));
  writeJson(projectFile(project), env);
  return `FORGOTTEN ${[url, browser ? 'the browser' : ''].filter(Boolean).join(', ')}`;
}

function run(args) {
  if (args.command === 'show') return `ENVIRONMENT ${JSON.stringify(show(args))}`;
  if (args.command === 'backend-down') return recordDown(args);
  if (args.command === 'browser') return recordBrowser(args);
  return forget(args);
}

if (require.main === module) {
  try {
    process.stdout.write(`${run(parseArgs(process.argv.slice(2)))}\n`);
  } catch (err) {
    process.stderr.write(`${(err && err.message) || err}\n`);
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, knownDown, downEntry, normalUrl, show, recordDown, recordBrowser, forget, run, projectFile };
