#!/usr/bin/env node
'use strict';

// Opens the pull request of a finished task (SKILL.md, Final summary: "Create pull request",
// through finish-pr.cjs; a split task's parts call it one by one). The token, the owner/repo slug and the request itself are codeReview's github.cjs -
// the same six token sources the review and fixPr use - so the button needs no `gh` installed.
// A branch that already has an open pull request gets that one back, not a second.
//
// Usage: node create-pr.cjs --root=<repository> --head=<branch> --base=<branch> --title=<text> --body-file=<path>
// Prints one line, a FIXED IDENTIFIER: `PR_CREATED <url>`, `PR_EXISTS <url>` or `PR_FAILED <reason>`.

const fs = require('node:fs');
const path = require('node:path');

const github = require('../../codeReview/scripts/github.cjs');

function parseArgs(argv) {
  const args = { root: '', head: '', base: '', title: '', bodyFile: '' };
  for (const arg of argv) {
    const m = arg.match(/^--(root|head|base|title|body-file)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --root, --head, --base, --title, --body-file)`);
    if (m[1] === 'root') args.root = m[2];
    else if (m[1] === 'head') args.head = m[2];
    else if (m[1] === 'base') args.base = m[2];
    else if (m[1] === 'title') args.title = m[2];
    else if (m[1] === 'body-file') args.bodyFile = m[2];
  }
  for (const key of ['root', 'head', 'base', 'title']) if (!args[key].trim()) throw new Error(`--${key} is required`);
  return args;
}

// `origin/master` and `refs/heads/x` are what a pipeline has to hand; GitHub wants the branch name.
const branchName = (ref) => String(ref).trim().replace(/^refs\/heads\//, '').replace(/^(?:refs\/remotes\/)?origin\//, '');

// The description is the feature's, never a tool's: no "Generated with Claude Code" footer, no
// co-author trailer, whatever template or habit put one into the file. Users asked for none.
const ATTRIBUTION = /^\s*(?:🤖\s*)?(?:generated (?:with|by)\b.*\bclaude\b.*|co-authored-by:.*\b(?:claude|anthropic)\b.*)$/i;
function withoutAttribution(body) {
  return String(body).split(/\r?\n/).filter((line) => !ATTRIBUTION.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// And it says what CHANGED - nothing of the run that built it. The brief once asked for the first
// sentence to say where the pipeline stopped and which steps were skipped; a reviewer of the code
// has no use for either, and the user asked for neither (2026-12-18). The brief no longer asks,
// post-result.cjs refuses a description that carries such a sentence while its author can still
// rewrite it, and what gets here anyway is taken out, a sentence at a time. Only what names the
// run: a step of the pipeline next to what became of it, or a phrase no feature is described by.
const STEPS = '(?:requirements|feature refinement|mockups|implementation|validation(?:\\s*(?:&|and)\\s*e2e)?|final code review|code review|mockoon mocks|story description|final regression)';
const RUN_PHRASES = [
  /\bcompleted with skipped steps\b/i,
  new RegExp(`\\bfailed at (?:the )?${STEPS}\\b`, 'i'),
  /\bnobody proved\b/i,
  /\bpipeline (?:stopped|failed|ended|was stopped|was cut|did not finish)\b/i,
  /\bfinalStatus\b/,
];
const STEP_REF = /\b(?:validation\s*(?:&|and)\s*e2e|final code review|code review|feature refinement|mockoon mocks|story description|final regression|(?:requirements|mockups|implementation|validation|review|regression) step)\b/i;
const STEP_FATE = /\b(?:skipped|unproven|not (?:been )?(?:proven|verified|validated|run)|did not (?:run|finish)|never ran|failed|timed out|was stopped)\b/i;
const sentencesOf = (text) => String(text).split(/(?<=[.!?])\s+/).filter((s) => s.trim());
const leadOf = (line) => (line.match(/^\s*(?:[-*+]|\d+[.)])\s+|^\s*#+\s+|^\s*/) || [''])[0];
function noteTest(finalStatus) {
  const status = String(finalStatus || '').trim().toLowerCase();
  return (s) => RUN_PHRASES.some((re) => re.test(s)) || (STEP_REF.test(s) && STEP_FATE.test(s))
    || (!!status && status !== 'completed' && s.toLowerCase().includes(status));
}
// The sentences of a description that speak of the run, as written.
function pipelineNotes(body, { finalStatus = '' } = {}) {
  const isNote = noteTest(finalStatus);
  return String(body).split(/\r?\n/).flatMap((line) => sentencesOf(line.slice(leadOf(line).length)).filter(isNote));
}
function withoutPipelineNotes(body, { finalStatus = '' } = {}) {
  const isNote = noteTest(finalStatus);
  return String(body).split(/\r?\n/).map((line) => {
    if (!line.trim()) return '';
    const lead = leadOf(line);
    const kept = sentencesOf(line.slice(lead.length)).filter((s) => !isNote(s));
    return kept.length ? `${lead}${kept.join(' ')}` : null;
  }).filter((line) => line !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function createPr(options, { send = github.request, findPr = github.findOpenPr, slugOf = github.repoSlug } = {}) {
  const root = path.resolve(options.root);
  const head = branchName(options.head);
  const base = branchName(options.base);
  const slug = slugOf(root);
  if (!slug) return `PR_FAILED ${root} has no github.com remote`;
  if (head === base) return `PR_FAILED the branch ${head} is its own base`;
  const open = findPr(root, head);
  if (open && open.pr) return `PR_EXISTS ${open.pr.url}`;
  let body = '';
  if (options.bodyFile) {
    try {
      body = fs.readFileSync(options.bodyFile, 'utf8');
    } catch (err) {
      return `PR_FAILED cannot read ${options.bodyFile} (${err.message})`;
    }
  }
  const res = send(root, { path: `/repos/${slug.owner}/${slug.repo}/pulls`, method: 'POST',
    body: { title: options.title.trim(), head, base, body: withoutPipelineNotes(withoutAttribution(body)) } });
  if (res.ok && res.json && res.json.html_url) return `PR_CREATED ${res.json.html_url}`;
  // Opened between the lookup and the request, by the user or another session.
  if (res.status === 422) {
    const again = findPr(root, head);
    if (again && again.pr) return `PR_EXISTS ${again.pr.url}`;
  }
  const detail = res.json && Array.isArray(res.json.errors) && res.json.errors.length
    ? `: ${res.json.errors.map((e) => e.message || e.code).filter(Boolean).join('; ')}` : '';
  return `PR_FAILED ${res.error || `HTTP ${res.status}`}${detail}`;
}

if (require.main === module) {
  let line;
  try {
    line = createPr(parseArgs(process.argv.slice(2)));
  } catch (err) {
    line = `PR_FAILED ${(err && err.message) || err}`;
  }
  process.stdout.write(`${line}\n`);
  process.exitCode = line.startsWith('PR_FAILED') ? 1 : 0;
}

module.exports = { parseArgs, createPr, branchName, withoutAttribution, withoutPipelineNotes, pipelineNotes };
