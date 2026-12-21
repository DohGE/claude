#!/usr/bin/env node
'use strict';

// The findings of a finished report an agent was asked about, and nothing else of the report.
//
// A report page is 0.3-2 MB of HTML with its data in one `<script id="report-data">` block; an
// agent told to "fix finding da3d32cd" Read the page (past one Read's limit: in pages), grepped it
// or wrote a node one-liner to parse it - every agent anew. This prints the findings as text.
//
// Usage: node findings-for.cjs --report=<raport.html|raport.md> [--ids=<id>,<id>...] [--severity=<level>+<level>]
//   --ids        only these finding ids (as the report shows them)
//   --severity   only these levels: critical, high, medium, low
// Prints one block per finding - `## <id> <severity> <file>:<lines>`, then `Reguła:`, `Problem:`,
// `Oczekiwane:` - and at the end `UNKNOWN <id> ...` (FIXED IDENTIFIER) for ids the report lacks.
// The rule's own words: rules-for.cjs --ids="<the Reguła line>".

const path = require('node:path');

const levels = ['critical', 'high', 'medium', 'low'];

function parseArgs(argv) {
  const args = { report: '', ids: [], severities: [] };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/s);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --report=<raport.html|raport.md> [--ids=<id>,...] [--severity=<level>+<level>])`);
    if (m[1] === 'report') args.report = m[2];
    else if (m[1] === 'ids') args.ids = m[2].split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (m[1] === 'severity') args.severities = m[2].split(/[+,]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!args.report) throw new Error('--report=<raport.html|raport.md> is required');
  const bad = args.severities.filter((s) => !levels.includes(s));
  if (bad.length) throw new Error(`Unknown --severity ${bad.join(', ')} (expected ${levels.join('|')}, joined by +)`);
  return args;
}

function findingsFor({ report, ids = [], severities = [] }, { read } = {}) {
  const all = (read || require('../../fixPr/scripts/pr-comments.cjs').findingsOfReport)(path.resolve(report));
  const wanted = new Set(ids);
  const found = all.filter((f) => (wanted.size === 0 || wanted.has(String(f.id || '').toLowerCase()))
    && (severities.length === 0 || severities.includes(String(f.severity || '').toLowerCase())));
  const have = new Set(all.map((f) => String(f.id || '').toLowerCase()));
  return { found, unknown: ids.filter((id) => !have.has(id)) };
}

const one = (text) => String(text === undefined || text === null ? '' : text).replace(/\s*\n\s*/g, ' ').trim();

function render({ found, unknown }) {
  const out = found.map((f) => [
    `## ${f.id} ${String(f.severity || '').toLowerCase()} ${f.file}:${one(f.lines)}`,
    `Reguła: ${one(f.rule)}`,
    `Problem: ${one(f.prProblem || f.problem)}`,
    `Oczekiwane: ${one(f.prExpected || f.expected)}`,
  ].join('\n'));
  if (unknown.length) out.push(`UNKNOWN ${unknown.join(' ')}`);
  return `${out.join('\n\n')}\n`;
}

function main() {
  try {
    process.stdout.write(render(findingsFor(parseArgs(process.argv.slice(2)))));
  } catch (err) {
    process.stderr.write(`${(err && err.message) || err}\n`);
    process.exit(1);
  }
}

module.exports = { parseArgs, findingsFor, render };

if (require.main === module) main();
