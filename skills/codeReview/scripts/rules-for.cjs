#!/usr/bin/env node
'use strict';

// The words of the rules a finding names, and nothing else of the rulebook.
//
// An agent that fixes review findings (implementNewFeature's review step, a fixPr worker) has
// each finding's rule as an address - `accessibility#34`, `code-quality#12; naming#3` - and read
// the whole instruction file, or the kind JSON that carries it, to see what the rule asks for:
// tens of kB for one sentence, once per agent. This prints that sentence.
//
// Usage: node rules-for.cjs --project=<project> --ids=<id#n>[,<id#n>...]
//   The ids as a report writes them: separated by `,` or `;`, a range (`naming#1-3`) or a list
//   (`naming#1,#3`) allowed. The rulebook is the one a review of that project loads: the skill's
//   instructions, the project's `.claude/doh/instructions/`, `.claude/doh/local/*.md` and the
//   folders `.claude/doh/codeReview.json` names.
// Prints one block per rule - `## <id#n> (<instruction name>, <severity>)` and its text - and at
// the end `UNKNOWN <id#n> ...` (FIXED IDENTIFIER) for addresses the rulebook does not hold.

const fs = require('node:fs');
const path = require('node:path');

const rulebook = require('./rulebook.cjs');

function parseArgs(argv) {
  const args = { project: process.cwd(), ids: [] };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/s);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --project=<project> --ids=<id#n>[,<id#n>...])`);
    if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'ids') args.ids = addressesOf(m[2]);
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (args.ids.length === 0) throw new Error('--ids=<id#n>[,<id#n>...] is required');
  return args;
}

// `naming#1-3; code-quality#12,#14` → naming#1, naming#2, naming#3, code-quality#12, code-quality#14.
function addressesOf(text) {
  const out = [];
  let id = '';
  for (const piece of String(text).split(/[;,\s]+/).filter(Boolean)) {
    const m = piece.match(/^([a-z0-9][a-z0-9-]*)?#(\d+)(?:-(\d+))?$/i);
    if (!m) continue;
    if (m[1]) id = m[1].toLowerCase();
    if (!id) continue;
    const from = Number(m[2]);
    const to = m[3] ? Math.min(Number(m[3]), from + 200) : from;
    for (let n = from; n <= to; n++) out.push(`${id}#${n}`);
  }
  return [...new Set(out)];
}

function loadFor(project, skillDir = path.join(__dirname, '..')) {
  const isDir = (dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const own = path.join(project, '.claude', 'doh', 'instructions');
  const local = path.join(project, '.claude', 'doh', 'local');
  return rulebook.loadRulebook([path.join(skillDir, 'instructions'), isDir(own) ? own : null], {
    localDir: isDir(local) ? local : null, sharedDirs: rulebook.projectRuleDirs(project), staticMaps: [],
  });
}

function rulesFor(project, ids, { rules = loadFor(path.resolve(project)) } = {}) {
  const found = [];
  const unknown = [];
  for (const address of ids) {
    const [id, n] = address.split('#');
    const def = rules.instructions.get(id);
    const text = def && def.items instanceof Map ? def.items.get(Number(n)) : null;
    if (!text) { unknown.push(address); continue; }
    const extra = def.extras instanceof Map ? def.extras.get(Number(n)) : null;
    found.push({ address, name: def.name || id, severity: (extra && extra.severity) || def.severity || '', text });
  }
  return { found, unknown };
}

function render({ found, unknown }) {
  const out = found.map((rule) => `## ${rule.address} (${[rule.name, rule.severity].filter(Boolean).join(', ')})\n${rule.text}`);
  if (unknown.length) out.push(`UNKNOWN ${unknown.join(' ')}`);
  return `${out.join('\n\n')}\n`;
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    process.stdout.write(render(rulesFor(args.project, args.ids)));
  } catch (err) {
    process.stderr.write(`${(err && err.message) || err}\n`);
    process.exit(1);
  }
}

module.exports = { parseArgs, addressesOf, rulesFor, render };

if (require.main === module) main();
