#!/usr/bin/env node
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { usageReader, ensureStableRelay } = require('./usage.cjs');
const { manualCommand, launchOrchestrator } = require('./launch-orchestrator.cjs');
const prFlow = require('./pr-flow.cjs');
const { prOpen, taskFinished, runFinished } = require('./run-status.cjs');
// The session holds auth.json — the user's real credentials — and SKILL.md asks the
// orchestrator to write the catch-all .gitignore next to it by hand. Doing it here too
// costs nothing and removes the one prose step whose omission would let step 6's
// `git add -A` stage those credentials. Best-effort: an existing file is left alone.
let ensureDohGitignore = null;
try {
  ({ ensureDohGitignore } = require('../../codeReview/scripts/review-context.cjs'));
} catch { /* the sibling skill is optional; the orchestrator still writes the file */ }

const STEP_NAMES = ['Requirements', 'Feature Refinement', 'Mockups', 'Implementation',
  'Validation & E2E', 'Code Review', 'Mockoon Mocks', 'Story Description', 'Final Code Review'];
// Ids stay fixed so agent prompts can hardcode their step number. That is why Story
// Description is 8 although it runs between Mockups and Implementation, and why Code Review
// (6) runs before Validation & E2E (5): steps were added and moved, and renumbering would
// have moved every step after them. The order is each task's `route`. Opt-in steps start
// disabled; the steps a switch on the form controls follow that switch from the step-1
// answer on.
const OPTIONAL_STEPS = [3, 8];
// `skipped` is a failed step the user chose to go on without (the failure gate's "Skip step"):
// it keeps its report, and the pipeline continues at the step after it.
const STATUSES = ['waiting', 'in_progress', 'completed', 'failed', 'skipped'];
// The preferred port, so the stepper usually lives at the same URL: the user can keep the
// tab open across runs, and everything the browser remembers for that origin - the
// agent settings, the E2E credentials - is still there on the next one. When another
// run (or another program) holds it, the server takes the next free one (listenWithFallback).
const DEFAULT_PORT = 9999;
// A predecessor killed a moment ago can still hold the preferred port's socket: this many
// retries, PORT_RETRY_MS apart, ride that out before the server moves on.
const PORT_RETRIES = 10;
const PORT_RETRY_MS = 200;
// How many ports after the preferred one are tried before the OS is asked for any free one.
const PORT_SPAN = 10;
// Taken, or reserved: Windows answers EACCES for a port inside an excluded range.
const PORT_TAKEN = new Set(['EADDRINUSE', 'EACCES']);
const REFINEMENT_STEP = 2;
const MOCKUP_STEP = 3;
const MOCKOON_STEP = 7;
const STORY_STEP = 8;
const REVIEW_STEP = 6;
const FINAL_REVIEW_STEP = 9;
// The steps added after the state file's shape was settled. A run resumed from an older
// file gets them appended.
const ADDED_STEPS = [STORY_STEP, FINAL_REVIEW_STEP];
// The order a task runs its steps in, Mockoon (7) aside: it runs only on demand. The code
// review comes before validation, so the E2E suite runs once, on code the review already
// fixed, and the final review re-checks what validation changed. A task resumed from a state
// file written before the final review existed keeps the route it was started on.
const ROUTE = [1, 2, 3, 8, 4, 6, 5, 9];
const LEGACY_ROUTE = [1, 2, 3, 8, 4, 5, 6];
const MOCKUP_DIR = 'generated-mockups';
const MOCKOON_FILE = 'mockoon.json';
const STORY_FILE = 'story.md';
const MOCKUP_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.woff2': 'font/woff2'
};
// Every sub-agent the pipeline spawns runs on a step, and a step's agent may spawn helpers
// of its own: the review steps' window walkers and fixers, and the validation step's spec
// authors - one agent per spec file of the E2E suite, written side by side. Each of them is its
// own setting, so no agent of the run is left on a model nobody chose; an unset one falls back to
// its step, then to the task-wide pair.
// Step 1 has no agent: the form IS step 1. FIXED IDENTIFIERS: the orchestrator reads these keys.
// (Validation's test runner and compliance check were roles until 0.32: the suite is now run in a
// context small enough to wait in, and the checklist is ticked by checklist.cjs from the run's own
// report. A state file that still names them simply loses those two keys.)
const AGENT_STEPS = [2, 3, 4, 5, 6, 7, 8, 9];
const AGENT_ROLES = { reviewWalker: REVIEW_STEP, reviewFixer: REVIEW_STEP, validationAuthor: 5,
  finalWalker: FINAL_REVIEW_STEP, finalFixer: FINAL_REVIEW_STEP };
// What the Agent tool accepts as a model override, and the effort levels the
// orchestrator knows how to turn into a thinking directive. Anything else is stored as
// '' (inherit): a value the spawn cannot use would only fail halfway through the run.
// The models are the session's own: at setup the orchestrator copies the tool's
// `model` enum into models.json, labelled with the versions it currently maps to. A
// list written here went stale with every release and named versions nobody ran.
// Without the file the bare aliases still spawn, they just cannot say which version.
const MODELS_FILE = 'models.json';
const FALLBACK_MODELS = [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }, { value: 'fable', label: 'Fable' }];
const AGENT_EFFORTS = ['low', 'medium', 'high', 'max'];
const MAX_BODY = 25 * 1024 * 1024;
// The panel renders the last 15 entries and the whole state document is re-sent to
// the browser once a second, per task — so the cap sits just above what is visible.
const MAX_LOG = 20;
// The chat is a conversation a human reads back, so it is capped far above the log:
// high enough that no real run reaches it, low enough that a looping agent cannot
// grow the state document without bound.
const MAX_CHAT = 200;
// `images` are the pictures attached to the task description: images only, and read with
// the description by every agent that reads it.
const UPLOAD_CATEGORIES = ['mockups', 'contracts', 'hints', 'images'];
const IMAGES = 'images';
// Images the user attaches to a correction or an answer on steps 2, 3 and 8. Kept apart
// from the form's own files: they belong to one message, never to the requirements, so
// they neither reach requirements.md nor count as a change to the form.
const ATTACHMENTS = 'attachments';
const MAX_ATTACHMENTS = 20;
// What the form and the composers preview as a thumbnail. An SVG can carry script; the
// preview route sends every image under a policy that runs none.
const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml'
};
const isImage = name => !!IMAGE_TYPES[path.extname(String(name)).toLowerCase()];
// The mockup step's screenshots, written by scripts/screenshot-mockups.cjs next to the
// mockups themselves. The only folder the page may ask the server to open.
const SCREENSHOT_DIR = 'mockup-screenshots';
const OPEN_FOLDERS = [SCREENSHOT_DIR];
const IMPLEMENTATION_STEP = 4;
// Every task has an orchestrator of its own (launch-orchestrator.cjs). One is listening while
// its waiter's poll is parked here and working between two polls; one not seen for this long,
// or whose poll was cut off mid-wait - which is what closing its terminal does to the waiter -
// is closed, and its task may be taken over.
const ORCHESTRATOR_IDLE_MS = 15 * 60 * 1000;
// A terminal opened for a task has this long to poll before the page offers to open another.
const LAUNCH_GRACE_MS = 5 * 60 * 1000;
// The route before implementation, in the order the stepper shows it. Ids are fixed, so
// Story Description (8) runs before Implementation (4).
const PRE_STEPS = [REFINEMENT_STEP, MOCKUP_STEP, STORY_STEP];
// A resubmitted form is diffed in named groups. A FLOW group is something a step before
// implementation reads, so changing it repeats that work; a SETTING is only read when a
// later step starts or a review run begins, so changing it alone repeats nothing.
// FIXED IDENTIFIERS: SKILL.md and the orchestrator read these names off `revision.changed`.
const FLOW_GROUPS = ['description', 'branch', 'steps', 'materials', 'mockups', 'contracts'];
const SETTING_GROUPS = ['codeReview', 'finalCodeReview', 'agents', 'authorization', 'commit'];
const FILE_GROUP = { hints: 'materials', mockups: 'mockups', contracts: 'contracts', images: 'description' };
// What each pre-implementation step's output is read by. Approved mockups also write the
// ## UI design section into the refinement's files, so a refinement that ran before them
// reads them too - but only once they were approved.
const READERS = { [REFINEMENT_STEP]: [MOCKUP_STEP, STORY_STEP], [MOCKUP_STEP]: [REFINEMENT_STEP, STORY_STEP],
  [STORY_STEP]: [] };
// Everything POST /api/state accepts. A body carrying anything else used to be
// answered 200 with nothing applied: an agent that wrote `currentOperationn`
// saw success, the panel stopped tracking its run, and the first sign of it was
// a step that sat at the same operation for twenty minutes. The prompts are
// hand-written and copied between six agents, which is exactly where a typo
// comes from, so the body is checked against this list instead.
// /api/answer is deliberately NOT checked this way: it is a pipe to the
// orchestrator, and what travels through it belongs to whoever reads it.
const STATE_FIELDS = new Set(['taskId', 'step', 'status', 'enabled', 'progress',
  'currentOperation', 'report', 'chat', 'logEntry', 'activeStep', 'branch', 'root', 'base',
  'question', 'reviewSummary', 'mockupReview', 'mockupChat', 'summary', 'reopenGate', 'mockupArtifact', 'pr',
  'language']);
// The questions an agent asks about the machine, not about the feature: the backend that does
// not answer, the Chrome extension, a sign-in in the tab it opened. Their ids are FIXED
// IDENTIFIERS of the validation briefs (`backend1`, `chrome2`, `login1`).
const ENV_QUESTION = /^(backend|chrome|login)\d*$/i;
// A ticket for /api/e2e-login: how long it lives. It is spent by its first use either way.
const LOGIN_TICKET_MS = 2 * 60 * 1000;
// What the "Create pull request" button leaves in the task's folder: what the flow it starts
// (pr-flow.cjs) is run from.
const PR_REQUEST_FILE = prFlow.REQUEST_FILE;
// A task's pull request: `requested` is the server's own, set when the button is pressed; the
// rest are what the flow reports once it ran. `requested`, `created` and `exists` keep the button
// from asking twice - and `requested` never outlives its flow (settlePr).
const PR_REPORTED = ['created', 'exists', 'failed'];
const PR_OPEN = ['requested', 'created', 'exists'];
// How often a running pull request flow is looked at.
const PR_POLL_MS = 1000;

// One task is one feature on one branch with its own eight-step pipeline, its own
// artifacts under tasks/<id>/ and its own sub-agents. A run holds one or more.
function taskState(id) {
  return {
    id, branch: '', root: null, base: null, route: [...ROUTE],
    steps: STEP_NAMES.map((name, i) => ({
      id: i + 1, name, status: 'waiting', progress: null,
      enabled: !OPTIONAL_STEPS.includes(i + 1),
      currentOperation: '', report: null, log: [], chat: []
    })),
    activeStep: 1, question: null, questionSeq: 0, mockupSeq: 0, reviewSeq: 0,
    reviewSummary: null, mockupReview: null, summary: null,
    step1: null, step1Submitted: false, authSaved: false,
    // What changed on disk since the last submission: { <category>: { <name>: added |
    // replaced | removed }, auth: true }. A file is uploaded or removed before the form is
    // sent, so by then the stored list already follows the disk and the diff alone would
    // miss it.
    step1Touched: {}
  };
}

// The step a task runs after `id`: the next one on its route that is switched on, or null when
// `id` is the last - the final summary follows. Mockoon (7) is on no route: it runs on demand.
function nextStepOf(task, id) {
  const route = Array.isArray(task.route) ? task.route : ROUTE;
  const at = route.indexOf(id);
  if (at === -1) return null;
  for (const next of route.slice(at + 1)) {
    const step = (task.steps || []).find(s => s.id === next);
    if (step && step.enabled !== false) return next;
  }
  return null;
}

// Why a failed step cannot be skipped, or null when it can. Every step of the route can, with one
// exception: the implementation of a split task builds its parts one after another, each on its
// own branch, so skipping it mid-way would leave the later parts unbuilt while every later step -
// the fix-ups, the per-part gate, one pull request per part - counts on all of them.
function unskippable(task, step) {
  if (!step || step.status !== 'failed') return 'the step the pipeline is on has not failed';
  if (step.id === MOCKOON_STEP) return 'Mockoon mocks run on demand - there is no step after them to go on to';
  if (step.id === IMPLEMENTATION_STEP && task.step1 && String(task.step1.taskSplit || '').trim()) {
    return 'a split task cannot skip Implementation: the parts not built yet would never exist';
  }
  return null;
}

// One transcript per step, appended to from three directions: the agent working on
// the step, the browser's composer, and the orchestrator's own mockup rounds.
function pushChat(step, msg) {
  if (!Array.isArray(step.chat)) step.chat = [];
  // Timed, because a transcript is also the only durable record of what the user wrote to a
  // step whose agent had already died. The orchestrator keeps such a line to hand to the
  // retry, and its own memory is summarised away on a long run - so the line has to be
  // recoverable from here, and recovering it means knowing which side of the failure it
  // fell on. Log entries have carried a time all along; these now do too.
  // The id is what the page deletes a line by. Per step and never reused, so a line dropped
  // past the cap or deleted cannot hand its number to the next one.
  const line = {
    id: step.chatSeq = (step.chatSeq || 0) + 1,
    role: msg.role === 'user' ? 'user' : 'agent',
    text: text(msg.text, MAX_CHAT_TEXT),
    time: new Date().toISOString(),
  };
  // Bare names under tasks/<id>/attachments/; the page shows them as thumbnails.
  if (Array.isArray(msg.attachments) && msg.attachments.length) line.attachments = msg.attachments;
  step.chat.push(line);
  if (step.chat.length > MAX_CHAT) step.chat.splice(0, step.chat.length - MAX_CHAT);
}

function pushLog(step, entry) {
  if (!Array.isArray(step.log)) step.log = [];
  step.log.push({ time: new Date().toISOString(), text: text(entry) });
  if (step.log.length > MAX_LOG) step.log.splice(0, step.log.length - MAX_LOG);
}

// The session that starts the run orchestrates its first task; `starter` is its id.
function initialState(starter = null) {
  const first = taskState('t1');
  first.orchestrator = { session: starter, claimedAt: starter ? new Date().toISOString() : null };
  return { tasks: [first], nextTaskId: 2 };
}

// One directory however it is spelled: separators, a trailing one, and case on Windows.
const rootKey = p => {
  const r = path.resolve(String(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

function safeName(raw) {
  const name = path.basename(String(raw || '').replace(/\\/g, '/'));
  return !name || name === '.' || name === '..' ? null : name;
}

const MAX_FIELD = 200 * 1024;
// A chat line is one message a human reads back in a transcript, not a pasted
// document, so it is capped far below the step-1 form. MAX_CHAT above says it keeps a
// looping agent from growing the state document without bound - and at the form's
// 200 KB it did not: 200 entries x 200 KB is 40 MB for ONE step, re-sent to the
// browser every second and rewritten to disk on every update. Measured, an ordinary
// chatty step (40 lines of 2 KB) weighs 82 KB, so this cap costs a real run nothing
// and bounds the runaway at 1.6 MB.
const MAX_CHAT_TEXT = 8 * 1024;
// Truncation has to be visible. A pasted OpenAPI contract or a long requirement that
// runs past the cap used to be cut mid-sentence with nothing said, and the refinement
// agent then designed against half a document it had no way to know was half. The
// marker travels into requirements.md and into the chat, where a human reads it, and
// it names the cap it hit so the two are told apart.
const text = (v, limit = MAX_FIELD) => {
  const value = String(v == null ? '' : v);
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)} […ucięte: pole przekroczyło ${Math.round(limit / 1024)} KB…]`;
};
const names = v => (Array.isArray(v) ? v : []).map(safeName).filter(Boolean).slice(0, 200);
// A pull request as the orchestrator reports it (POST /api/state `pr`); null clears it. A split
// task opens one pull request per part, so `urls` carries all of them and `url` the first.
function prRecordOf(raw) {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || !PR_REPORTED.includes(raw.status)) {
    throw new Error(`pr needs a status of ${PR_REPORTED.join(', ')}`);
  }
  const out = { status: raw.status, at: new Date().toISOString() };
  const urls = (Array.isArray(raw.urls) ? raw.urls : raw.url ? [raw.url] : []).map(u => brief(u, 500)).filter(Boolean).slice(0, 20);
  if (urls.length) Object.assign(out, { url: urls[0], urls });
  if (raw.reason) out.reason = text(raw.reason, MAX_CHAT_TEXT);
  if (raw.commit) out.commit = brief(raw.commit, 200);
  // What became of the task's worktree once its pull request was open: `removed`, or `kept: <why>`.
  if (raw.worktree) out.worktree = brief(raw.worktree, 300);
  return out;
}
// One line of a step's log: an answer of a paragraph is still one entry the eye can take in.
const brief = (v, limit = 120) => {
  const value = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
};

const pick = (allowed, v) => (allowed.includes(String(v == null ? '' : v)) ? String(v) : '');

// models.json as the orchestrator writes it: [{ "value": "opus", "label": "Opus 5.5" }].
// The value goes to the spawn, so it has to look like a model name; the label is only
// shown, so a missing one falls back to the value. A file that yields nothing usable -
// absent, unparsable, the wrong shape - means the fallback, never an empty list: a
// select holding only Inherit would hide that the setting exists at all.
function loadModels(sessionDir) {
  let raw;
  try {
    raw = JSON.parse(decodeBody(fs.readFileSync(path.join(sessionDir, MODELS_FILE))));
  } catch (_e) {
    return FALLBACK_MODELS;
  }
  const seen = new Set();
  const models = (Array.isArray(raw) ? raw : []).flatMap(m => {
    const value = m && typeof m.value === 'string' ? m.value.trim() : '';
    if (!/^[A-Za-z0-9][\w.[\]-]{0,63}$/.test(value) || seen.has(value)) return [];
    seen.add(value);
    const label = typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 40) : value;
    return [{ value, label }];
  }).slice(0, 20);
  return models.length ? models : FALLBACK_MODELS;
}

// Which model each of this task's sub-agents runs on, and how hard it is told to think.
// Stored as a full shape - every step present, unset values as '' - so the orchestrator
// reads one key per step instead of guessing whether a missing one means inherit.
function agentsOf(raw, models) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const steps = a.steps && typeof a.steps === 'object' ? a.steps : {};
  const roles = a.roles && typeof a.roles === 'object' ? a.roles : {};
  const pair = s => {
    const v = s && typeof s === 'object' ? s : {};
    return { model: pick(models, v.model), effort: pick(AGENT_EFFORTS, v.effort) };
  };
  return {
    model: pick(models, a.model), effort: pick(AGENT_EFFORTS, a.effort),
    steps: Object.fromEntries(AGENT_STEPS.map(n => [String(n), pair(steps[n])])),
    roles: Object.fromEntries(Object.keys(AGENT_ROLES).map(r => [r, pair(roles[r])]))
  };
}

// The review step runs /doh:codeReview one to three times, and the form sets the flags of
// every run. They are read from that skill's own SKILL.md, whose "What the flags do" list
// (Step 1) is what the skill tells its user it takes, and read per request, so a flag added or
// renamed there reaches the form without this file being touched. A copy kept here would
// go stale the way the hardcoded model list did, and a stale flag is worse than a missing
// one: codeReview takes a word it does not know for a branch name. The description is the
// README's usage row where there is one, written for a person; else the bullet's own
// first sentence.
const CODE_REVIEW_DIR = path.join(__dirname, '..', '..', 'codeReview');
const MAX_REVIEW_RUNS = 3;
// One run: the final review's `--since-last` run re-checks every fix this one leaves behind, so a
// second run here only paid for the same files twice.
const defaultReviewRuns = () => [{ flags: [] }];
// The final review re-checks what validation changed since the review before it.
const defaultFinalReviewRuns = () => [{ flags: ['--since-last'] }];

function flagText(row, bullet) {
  let s = row ? row.replace(/^any of the above, but /, '')
    : bullet.replace(/^pass it through to the context script(?: \([^)]*\))?[:.]?\s*/, '');
  s = s.replace(/\s*\(see (?:\[[^\]]*\]\([^)]*\)|[^()[\]])*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ').trim();
  if (!row) s = (s.match(/^.*?[.!?](?=\s|$)/) || [s])[0];
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// [{ name, description }], or null when the skill cannot be read.
function readReviewFlags() {
  let skill;
  let readme = '';
  try {
    skill = fs.readFileSync(path.join(CODE_REVIEW_DIR, 'SKILL.md'), 'utf8').replace(/\r\n?/g, '\n');
  } catch (_e) {
    return null;
  }
  try {
    readme = fs.readFileSync(path.join(CODE_REVIEW_DIR, 'README.md'), 'utf8').replace(/\r\n?/g, '\n');
  } catch (_e) { /* the bullets alone still describe every flag */ }
  const rows = new Map();
  for (const m of readme.matchAll(/^\| `\/codeReview(?: \[target\])? (--[a-z][\w-]*)` \| (.+) \|$/gm)) {
    rows.set(m[1], m[2]);
  }
  const start = skill.search(/^ {3}What the flags do\b/m);
  if (start === -1) return null;
  const end = skill.indexOf('\n3. ', start);
  const flags = [];
  // A bullet: the flags it names (`--no-static` / `--static-types` share one), a dash, and their
  // text with the lines indented under it.
  for (const m of skill.slice(start, end === -1 ? undefined : end)
    .matchAll(/^ {3}- ((?:`--[^`]+`(?:, | \/ )?)+) — (.*(?:\n {5}.*)*)/gm)) {
    for (const f of m[1].matchAll(/`(--[a-z][\w-]*)(=[^`]*)?`/g)) {
      // A switch has nowhere to put a value, so a flag that takes one is not the form's to set.
      // --project, the pipeline's own (the review agent always points it at the task's worktree),
      // is not in that list at all.
      if (f[2] || flags.some(x => x.name === f[1])) continue;
      flags.push({ name: f[1], description: flagText(rows.get(f[1]), m[2]) });
    }
  }
  return flags;
}

// Every run as { flags: [...] }, in the skill's own order. `known` is the flag names
// readReviewFlags() found; null keeps any well-formed flag, so a skill that cannot be
// read for a moment does not wipe what the user set. A missing or empty list is the
// default, the two passes the review step ran before they could be configured.
function reviewRunsOf(raw, known, fallback = defaultReviewRuns) {
  if (!Array.isArray(raw) || !raw.length) return fallback();
  return raw.slice(0, MAX_REVIEW_RUNS).map(r => {
    const given = new Set((Array.isArray(r && r.flags) ? r.flags : []).map(String));
    return { flags: known ? known.filter(f => given.has(f))
      : [...given].filter(f => /^--[a-z][a-z0-9-]*$/.test(f)) };
  });
}

// The step-1 form, and nothing else a client happens to send. `models` are the values
// this session can spawn, `reviewFlags` what readReviewFlags() returned.
function formOf(body, models, reviewFlags) {
  // The task description and the business requirements were two fields until they were
  // merged: every agent read them together anyway. A form saved before that - a resumed
  // run, a copied task - still carries the second one, so it is folded in, not lost.
  const description = [body.taskDescription, body.businessRequirements]
    .map(v => String(v == null ? '' : v)).filter(v => v.trim()).join('\n\n');
  const known = reviewFlags && reviewFlags.map(f => f.name);
  return {
    taskDescription: text(description),
    branch: text(body.branch),
    // The message of the one commit the "Create pull request" button makes. The page requires
    // it; a form saved before the field existed has none, and the button then asks for
    // nothing - the orchestrator falls back to the branch name.
    commitMessage: text(body.commitMessage).trim(),
    // How the task is cut into parts, one branch each (`<branch>-part-<n>`). Empty: one branch.
    taskSplit: text(body.taskSplit).trim(),
    contractsText: text(body.contractsText),
    hintsNote: text(body.hintsNote),
    mockups: names(body.mockups), contracts: names(body.contracts), hints: names(body.hints),
    images: names(body.images).filter(isImage),
    authProvided: !!body.authProvided,
    // A form from before the switch existed ran the refinement, so only an explicit
    // false turns it off.
    refinement: body.refinement !== false,
    generateMockups: !!body.generateMockups,
    // The mockups' dark-theme twins, for an app that has a dark theme. On unless switched off:
    // users who were not shown them asked for them in a second round.
    darkMockups: body.darkMockups !== false,
    storyDescription: !!body.storyDescription,
    codeReview: reviewRunsOf(body.codeReview, known),
    // The review after validation: on unless switched off, with runs of its own.
    finalReview: body.finalReview !== false,
    finalCodeReview: reviewRunsOf(body.finalCodeReview, known, defaultFinalReviewRuns),
    agents: agentsOf(body.agents, models)
  };
}

// The steps a switch on the form controls. The stepper shows a disabled step as absent,
// so the tiles follow the form as soon as it is submitted.
function applySwitches(task) {
  const f = task.step1;
  for (const [id, on] of [[REFINEMENT_STEP, f.refinement], [MOCKUP_STEP, f.generateMockups],
    [STORY_STEP, f.storyDescription], [FINAL_REVIEW_STEP, f.finalReview]]) {
    const step = (task.steps || []).find(s => s.id === id);
    // A task on the route from before the final review existed never runs one.
    if (step) step.enabled = id === FINAL_REVIEW_STEP && !(task.route || ROUTE).includes(id) ? false : on;
  }
}

const SWITCHES = { [REFINEMENT_STEP]: 'refinement', [MOCKUP_STEP]: 'generateMockups',
  [STORY_STEP]: 'storyDescription' };
const ROUTE_ORDER = [...PRE_STEPS, IMPLEMENTATION_STEP];

// What a resubmitted form changed against the last submitted one, and the earliest step
// whose work that makes stale. `restartAt` is null when nothing that already ran read what
// changed: a step the route has not reached yet reads the new form when it starts anyway.
function revisionOf(task, before, after) {
  const touched = task.step1Touched || {};
  const files = [];
  for (const cat of UPLOAD_CATEGORIES) {
    const marks = { ...(touched[cat] || {}) };
    // A form stored before a category existed has no list for it.
    const was = before[cat] || [];
    const now = after[cat] || [];
    for (const n of now) if (!was.includes(n) && !marks[n]) marks[n] = 'added';
    for (const n of was) if (!now.includes(n)) marks[n] = 'removed';
    for (const [name, change] of Object.entries(marks)) files.push({ category: cat, name, change });
  }
  const on = (form, id) => !!form[SWITCHES[id]];
  const switchedOn = PRE_STEPS.filter(id => on(after, id) && !on(before, id));
  const switchedOff = PRE_STEPS.filter(id => !on(after, id) && on(before, id));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const groups = new Set(files.map(f => FILE_GROUP[f.category]));
  if (before.taskDescription !== after.taskDescription) groups.add('description');
  if (before.branch !== after.branch || (before.taskSplit || '') !== (after.taskSplit || '')) groups.add('branch');
  // The dark twins are the mockup step's own business: only that step repeats for them.
  const darkChanged = (before.darkMockups !== false) !== (after.darkMockups !== false);
  if (switchedOn.length || switchedOff.length || darkChanged) groups.add('steps');
  if (before.hintsNote !== after.hintsNote) groups.add('materials');
  if (before.contractsText !== after.contractsText) groups.add('contracts');
  if (!same(before.codeReview, after.codeReview)) groups.add('codeReview');
  if (before.finalReview !== after.finalReview || !same(before.finalCodeReview, after.finalCodeReview)) {
    groups.add('finalCodeReview');
  }
  if ((before.commitMessage || '') !== (after.commitMessage || '')) groups.add('commit');
  if (!same(before.agents, after.agents)) groups.add('agents');
  if (before.authProvided !== after.authProvided || touched.auth) groups.add('authorization');
  const changed = [...FLOW_GROUPS, ...SETTING_GROUPS].filter(g => groups.has(g));

  const status = id => ((task.steps || []).find(s => s.id === id) || {}).status;
  const started = id => !!status(id) && status(id) !== 'waiting';
  const route = [...PRE_STEPS.filter(id => on(after, id)), IMPLEMENTATION_STEP];
  const candidates = [];
  // A change to what the steps read repeats the first of them that already ran. The branch
  // is not among it: nothing before implementation reads it.
  if (['description', 'materials', 'mockups', 'contracts'].some(g => groups.has(g))) {
    const first = route.find(id => id !== IMPLEMENTATION_STEP && started(id));
    if (first) candidates.push(first);
  }
  // A step switched on runs where the route reaches it - unless a step after it already
  // ran without it, which then has to go round again behind it.
  for (const id of switchedOn) {
    if (route.slice(route.indexOf(id) + 1).some(started)) candidates.push(id);
  }
  if (darkChanged && on(after, MOCKUP_STEP) && started(MOCKUP_STEP)) candidates.push(MOCKUP_STEP);
  // A step switched off takes its output with it, so whatever already read that output
  // repeats. The one the pipeline is sitting on hands over to the next step of the route.
  for (const id of switchedOff) {
    candidates.push(...READERS[id].filter(r => route.includes(r) && started(r)
      && (id !== MOCKUP_STEP || status(MOCKUP_STEP) === 'completed' || r !== REFINEMENT_STEP)));
    if (task.activeStep === id) {
      candidates.push(route.find(r => ROUTE_ORDER.indexOf(r) > ROUTE_ORDER.indexOf(id)));
    }
  }
  const restartAt = ROUTE_ORDER.find(id => candidates.includes(id)) || null;
  return { changed, restartAt, switchedOn, switchedOff, files };
}

// The pipeline goes back to `restartAt` the moment the form is accepted, before the
// orchestrator has read the answer: the page sends the user there and has to find that
// step working, and every step after it not yet reached, exactly as on the first run.
function restartFrom(task, revision) {
  const at = ROUTE_ORDER.indexOf(revision.restartAt);
  for (const step of task.steps || []) {
    const i = ROUTE_ORDER.indexOf(step.id);
    if ((i > at && step.status !== 'waiting') || revision.switchedOff.includes(step.id)) {
      Object.assign(step, { status: 'waiting', progress: null, currentOperation: '', report: null });
      delete step.stopped;
    }
  }
  const step = (task.steps || []).find(s => s.id === revision.restartAt);
  if (!step) return;
  delete step.stopped;
  Object.assign(step, { status: 'in_progress', progress: 5, report: null,
    currentOperation: step.id === IMPLEMENTATION_STEP ? 'Starting implementation'
      : 'Requirements changed - repeating this step' });
  pushLog(step, `Requirements changed (${revision.changed.join(', ')}) - the pipeline continues from here`);
  task.activeStep = step.id;
  // A question or a gate left standing would keep the old round on screen and take an
  // answer for a round that no longer exists.
  task.question = null;
  task.questionSeq = (task.questionSeq || 0) + 1;
  task.reviewSummary = null;
  task.mockupReview = null;
}

// Best effort and detached: the folder opens in the user's file manager on this machine,
// which is the machine the server runs on.
function openInFileManager(dir) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer', [dir]]
    : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
  const child = require('child_process').spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

// Clients are LLM sub-agents; despite instructions some post through
// PowerShell, which re-encodes bodies to UTF-16 (Out-File default) or the
// Windows ANSI codepage (cp1250 on Polish systems), so sniff instead of
// assuming UTF-8.
function decodeBody(buf) {
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.slice(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return Buffer.from(buf.slice(2)).swap16().toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    buf = buf.slice(3);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_e) {
    try {
      return new TextDecoder('windows-1250').decode(buf);
    } catch (_e2) {
      return buf.toString('latin1'); // small-ICU Node builds
    }
  }
}

// The cap has to be reported, not just enforced. Destroying the socket first left the
// page with a bare network failure, so an upload past the limit read as "the server is
// gone" - and the user went looking for a dead server instead of a smaller file.
function readBody(req, res) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (over) return;
      if (size > MAX_BODY) {
        // Drain the rest instead of destroying the socket: a response written while the
        // upload is still in flight does not reach the client, so cutting it here is what
        // made an over-size file look like a dead server. Chunks stop being kept, so the
        // memory stays bounded however long the client keeps sending.
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) return resolve(decodeBody(Buffer.concat(chunks)));
      const limit = Math.round(MAX_BODY / (1024 * 1024));
      if (res && !res.headersSent) sendJson(res, 413, { error: `body over ${limit} MB` });
      reject(new Error(`body over ${limit} MB`));
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

// The stepper page, curl and the waiter pass; a request another site made the browser send
// does not. Host is checked first because the other two are only ever compared against it.
function sameOrigin(req, url) {
  const host = req.headers.host || '';
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false;
  // The mockup preview is a sandboxed frame - an opaque origin - so the project stylesheet and
  // fonts its screens link arrive cross-site, with `Origin: null`. Refused, they rendered every
  // round unstyled (ERR_BLOCKED_BY_ORB in the panel, 200 from curl), and the user sent the same
  // "no project styling" feedback round after round. A task's generated-mockups are read-only
  // files of a known type; nothing else gets this pass.
  if (req.method === 'GET' && url.pathname.startsWith(`/${MOCKUP_DIR}/`)) return true;
  const origin = req.headers.origin;
  if (origin && origin.toLowerCase() !== `http://${host.toLowerCase()}`) return false;
  const site = req.headers['sec-fetch-site'];
  const page = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html');
  return !site || site === 'same-origin' || site === 'none' || page;
}

function createApp(sessionDir, opts = {}) {
  const dohDir = path.dirname(path.resolve(sessionDir));
  // Every run of one project shares this; two projects never do. With a fixed port
  // the browser has ONE origin for every project on the machine, so anything it
  // remembers per project - the E2E credentials above all - has to be filed under a
  // key like this or project A's login would prefill project B's form. Hashed
  // because a filesystem path has no business sitting in browser storage.
  const projectKey = crypto.createHash('sha1').update(dohDir).digest('hex').slice(0, 12);
  if (ensureDohGitignore && path.basename(dohDir) === 'doh') {
    try { ensureDohGitignore(dohDir); } catch { /* best effort */ }
  }
  // Read once: the orchestrator writes the file before it starts the server.
  const models = loadModels(sessionDir);
  const modelValues = models.map(m => m.value);
  const form = body => formOf(body, modelValues, readReviewFlags());
  // The session that started the server orchestrates the first task of a fresh run; every
  // other task gets a session of its own, opened by `launcher` (null in the tests, which must
  // never open a terminal). The usage corner reads each one's own snapshot (usage.cjs).
  const starterSession = opts.starterSession !== undefined ? opts.starterSession
    : process.env.CLAUDE_CODE_SESSION_ID || null;
  const launcher = opts.launchOrchestrator || null;
  const projectDir = path.resolve(opts.project || process.cwd());
  const readers = new Map();
  // The status line launcher no plugin update moves (usage.cjs ensureStableRelay), written once
  // per server, on the first poll that needs it.
  let stableRelay;
  const readUsage = opts.readUsage || (session => {
    if (!readers.has(session)) {
      if (stableRelay === undefined) stableRelay = ensureStableRelay();
      // Only the starting session's effort is in this process's environment.
      readers.set(session, usageReader({ sessionId: session, env: session === starterSession ? process.env : {}, launcher: stableRelay }));
    }
    return readers.get(session)();
  });
  const stateFile = path.join(sessionDir, 'pipeline-state.json');
  let state;
  let droppedQuestions = 0;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    // A state file from before tasks existed cannot be migrated meaningfully —
    // its single run has no branch and no task dir. Start clean instead.
    if (!Array.isArray(state.tasks) || !state.tasks.length) state = initialState(starterSession);
    // Validation used to run one task at a time, through a slot this server kept. Every task
    // runs it on its own now (its own dev port, its own browser tab), so the slot a resumed
    // run still records is dropped.
    delete state.e2e;
    for (const t of state.tasks) delete t.e2eStep;
    // A run resumed from a state file written by an older version has no chats. The
    // field is read on every render and appended to by every agent, so it is filled
    // in here rather than defended against at each of those places.
    for (const t of state.tasks) {
      // A step added since the file was written - Story Description - is appended by id,
      // in the state a new task would give it. Only those: a file that lacks one of the
      // original seven is damaged, not old, and filling the gap in would hide it.
      if (!Array.isArray(t.steps)) t.steps = [];
      // A file from before the final review existed: its task keeps the order it was started
      // in - validation, then the one review - and the final review step it gets never runs.
      if (!Array.isArray(t.route)) t.route = t.steps.some(s => s.id === FINAL_REVIEW_STEP) ? [...ROUTE] : [...LEGACY_ROUTE];
      if (t.base === undefined) t.base = null;
      for (const st of taskState(t.id).steps) {
        if (ADDED_STEPS.includes(st.id) && !t.steps.some(s => s.id === st.id)) {
          if (!t.route.includes(st.id)) st.enabled = false;
          t.steps.push(st);
        }
      }
      for (const st of t.steps) {
        if (!Array.isArray(st.chat)) st.chat = [];
        // Lines written before they had ids get them in order, so they can be deleted too.
        for (const m of st.chat) if (m.id == null) m.id = st.chatSeq = (st.chatSeq || 0) + 1;
      }
      // Through the same normalisation as a submitted form: it merges the business
      // requirements of an older form into the description and fills in the switches
      // and the review runs. And a run resumed in a session whose Agent tool no longer
      // offers a model it picked would fail at that step's spawn; it inherits instead,
      // and the form shows it that way.
      if (t.step1 && typeof t.step1 === 'object') t.step1 = form(t.step1);
      // A run resumed after its sessions were closed (`orphaned`): every agent is gone, and a
      // question about the machine as it was then - "start the backend", "sign in in the tab I
      // opened" - asks for something whose other half no longer exists. One such question came
      // back on screen with its dev server dead, and the user confirmed a sign-in into nothing.
      // The fresh agent checks again and asks again if it still has to. A question about the
      // feature stays: its answer reaches the fresh agent with the step's transcript.
      if (opts.orphaned && t.question && ENV_QUESTION.test(String(t.question.id || ''))) {
        const step = t.steps.find(s => s.id === t.activeStep);
        if (step && step.status === 'in_progress') {
          pushLog(step, `Question ${brief(t.question.id, 40)} dropped on resume: the agent that asked it ended with its session`);
          step.currentOperation = 'Resuming in a new session';
          // Kept for the agent that takes the step over (task-info.cjs `step.droppedQuestion`): it
          // checks that one thing first, instead of working its way back to the same question
          // through everything that led the first agent to it.
          step.droppedQuestion = { id: String(t.question.id || ''), text: String(t.question.text || ''),
            options: Array.isArray(t.question.options) ? t.question.options.map(String) : [] };
        }
        t.question = null;
        t.questionSeq = (t.questionSeq || 0) + 1;
        droppedQuestions++;
      }
    }
  } catch (_e) {
    // Losing the state silently is the worst outcome: the run reappears at step 1
    // with no sign of what happened. Keep the unreadable file so it can be
    // inspected (or salvaged by hand) instead of being overwritten by the first
    // update of the fresh run.
    try {
      if (fs.existsSync(stateFile)) fs.renameSync(stateFile, `${stateFile}.corrupt`);
    } catch (_e2) { /* best effort: a fresh start still beats refusing to run */ }
    state = initialState(starterSession);
  }
  // A server on a run means the run is in use: one the user closed (`closedAt`, set by a shutdown)
  // is open again - `resume-run.cjs --resume <stamp>` is how a closed run comes back.
  const reopened = !!state.closedAt;
  delete state.closedAt;
  // The page polls the file's content, not this process's memory, through the next update only -
  // a dropped question must not come back if the server dies again before one arrives.
  if (droppedQuestions || reopened) persist();

  // Each task's orchestrator as this process has seen it: { session, listening, seen, gone }.
  // Not persisted - only a poll proves a session alive, and none has reached a server that
  // has just started. A session the state names counts as seen at the start, so a restart
  // does not hand its task to whichever session polls first - unless the run is resumed after
  // its sessions were closed (`orphaned`, resume-run.cjs): then each one is gone already, and the
  // session opened for its task takes it over at the first poll instead of being turned away
  // for ORCHESTRATOR_IDLE_MS.
  const startedAt = Date.now();
  const live = new Map();
  for (const t of state.tasks) {
    if (t.orchestrator && t.orchestrator.session) {
      live.set(t.id, opts.orphaned
        ? { session: t.orchestrator.session, listening: 0, seen: 0, gone: true }
        : { session: t.orchestrator.session, listening: 0, seen: startedAt, gone: false });
    }
  }

  const findTask = id => state.tasks.find(t => t.id === id);
  // By id, never by position. Ids are the contract every agent prompt hardcodes;
  // a state file resumed from a version that ordered the steps differently would
  // send step 3's chat wherever index 2 happens to sit, and a shorter one would
  // send it to `undefined`. Both are silent - the agent sees 200 either way.
  const findStep = (task, id) => (task.steps || []).find(s => s.id === id);
  // The step an answer from the page goes to, when the user had stopped it: a message names
  // its step, mockup feedback is step 3's, and an answer or a gate decision belongs to the
  // step the pipeline is on.
  const stoppedStepOf = (task, body) => {
    const id = body.kind === 'message' ? Number(body.step)
      : body.kind === 'mockup' ? MOCKUP_STEP
        : body.kind === 'answer' || body.kind === 'decision' ? task.activeStep : null;
    const step = id == null ? null : findStep(task, id);
    return step && step.stopped ? step : null;
  };
  const taskDir = id => path.join(sessionDir, 'tasks', id);
  const openFolder = opts.openFolder || openInFileManager;
  // Once implementation has started, what it was built from stays put: only the settings
  // a later step reads when it starts - the review runs, the agents, the E2E login - may
  // still change. Once the summary exists, nothing does.
  const implementing = task => {
    const step = findStep(task, IMPLEMENTATION_STEP);
    return !!step && step.status !== 'waiting';
  };
  const flowFrozen = task => !!task.summary || (task.step1Submitted && implementing(task));
  const FROZEN = 'implementation has started - only the code review, agent and authorization '
    + 'settings can still change';

  const alive = l => !!l && (l.listening > 0 || (!l.gone && Date.now() - l.seen < ORCHESTRATOR_IDLE_MS));
  // none: no session was ever started or seen for the task; starting: a terminal was opened
  // and its session has not polled yet; listening: its waiter is parked here; working: it is
  // between two polls; closed: it is gone, or never came up.
  function orchestratorStatus(task) {
    const o = task.orchestrator;
    if (!o) return 'none';
    const l = live.get(task.id);
    if (l && l.listening > 0) return 'listening';
    const launched = o.launchedAt ? Date.parse(o.launchedAt) : 0;
    if (launched && (!l || l.seen < launched)) {
      return !o.launchError && Date.now() - launched < LAUNCH_GRACE_MS ? 'starting' : 'closed';
    }
    if (!l) return 'none';
    return alive(l) ? 'working' : 'closed';
  }
  const orchestratorView = task => ({ status: orchestratorStatus(task),
    session: (task.orchestrator && task.orchestrator.session) || null,
    launchError: (task.orchestrator && task.orchestrator.launchError) || null });

  // Opens the task's terminal. The record is written before the launch is awaited, so a form
  // sent twice in a row opens one terminal, not two.
  async function launchFor(task) {
    if (!task.orchestrator) task.orchestrator = { session: null, claimedAt: null };
    Object.assign(task.orchestrator, { launchedAt: new Date().toISOString(), launchError: null });
    persist();
    let r;
    try {
      r = await launcher({ project: projectDir, taskId: task.id, port: server.address().port });
    } catch (e) {
      r = { launched: false, command: manualCommand(task.id, server.address().port), cwd: projectDir, error: e.message };
    }
    if (!r.launched) task.orchestrator.launchError = r.error || 'the terminal did not open';
    persist();
    return r;
  }

  // Uploads and removals happen before the form is sent, so they are recorded as they
  // happen and read when it arrives. The first submission has nothing to differ from.
  function touch(task, category, name, change) {
    if (!task.step1Submitted) return;
    const touched = task.step1Touched || (task.step1Touched = {});
    const marks = touched[category] || (touched[category] = {});
    const was = marks[name];
    if (change === 'removed') {
      if (was === 'added') delete marks[name];
      else marks[name] = 'removed';
    } else {
      marks[name] = was === 'added' ? 'added' : was === 'removed' ? 'replaced' : change;
    }
  }

  // The images a message names, as stored under tasks/<id>/attachments/: names the page
  // never uploaded are dropped rather than passed on as paths to nothing.
  function attachmentsOf(task, raw) {
    const dir = path.join(taskDir(task.id), ATTACHMENTS);
    return names(raw).filter(n => isImage(n) && fs.existsSync(path.join(dir, n)))
      .slice(0, MAX_ATTACHMENTS);
  }

  // What the user answered leaves the page the moment it is sent, not when the orchestrator
  // gets round to it: a question or a gate left on screen until the agent's next post replaced
  // it asked again for a decision already made, with the reply trailing under it. So it is
  // taken down here, and what was decided is filed on the step - an answer in its log,
  // feedback in its transcript - where the progress view that takes its place shows it.
  // Everything is still forwarded: a reply to a question already replaced takes nothing down,
  // and the orchestrator, which knows what it was for, decides what it means.
  function consumeGate(task, body, attached) {
    const active = findStep(task, task.activeStep);
    const images = attached.length ? ` (+${attached.length} image${attached.length > 1 ? 's' : ''})` : '';
    const say = (step, operation, entry) => {
      if (!step) return;
      step.currentOperation = operation;
      if (entry) pushLog(step, entry);
    };
    if (body.kind === 'answer') {
      if (!task.question || String(task.question.id) !== String(body.questionId)) return;
      task.question = null;
      task.questionSeq = (task.questionSeq || 0) + 1;
      say(active, 'Processing answer…', `${body.questionId}: ${brief(body.value)}${images}`);
    } else if (body.kind === 'decision') {
      const review = task.reviewSummary;
      const what = task.activeStep === STORY_STEP ? 'story' : 'plan';
      if (body.decision === 'approve' && review && !review.answered) {
        task.reviewSummary = null;
        say(active, 'Approved — moving on…', `The ${what} was approved`);
      } else if (body.decision === 'feedback' && active) {
        // Into the transcript even with the gate already down: what went to the agent is
        // what the transcript is the record of.
        pushChat(active, { role: 'user', text: body.text, attachments: attached });
        if (review && !review.answered) {
          review.answered = new Date().toISOString();
          say(active, `Reworking the ${what}…`);
        }
      } else if (body.decision === 'retry' && active && active.status === 'failed') {
        // The orchestrator respawns the agent; the step stops showing the failure now.
        active.status = 'in_progress';
        active.report = null;
        say(active, 'Retrying the step…', 'Retry requested');
      } else if (body.decision === 'skip' && active && !unskippable(task, active)) {
        // The user goes on without this step. It keeps its report - what failed stays readable -
        // and the answer tells the orchestrator where the pipeline continues, so it never has
        // to work the route out itself.
        active.status = 'skipped';
        body.next = nextStepOf(task, active.id);
        say(active, 'Skipped by the user', 'Skipped by the user');
      }
    } else if (body.kind === 'mockup') {
      const step = findStep(task, MOCKUP_STEP);
      const review = task.mockupReview;
      if (body.decision === 'feedback') {
        pushChat(step, { role: 'user', text: body.text, attachments: attached });
        if (review && !review.answered) {
          review.answered = new Date().toISOString();
          say(step, 'Reworking the mockups…');
        }
      } else if (body.decision === 'approve' && review && !review.answered) {
        task.mockupReview = null;
        say(step, 'Approved — updating spec, plan and checklist…', 'The mockups were approved');
      } else if (body.decision === 'approve' && review && review.answered) {
        // The last round approved while the agent reworks it: the rework is dropped, and the
        // orchestrator stops the agent and has it put that round back before recording it.
        task.mockupReview = null;
        body.duringRework = true;
        say(step, 'Approved — dropping the rework, recording the approved round…',
          'The mockups were approved during the rework');
      } else if (body.decision === 'artifact') {
        // A Claude artifact of the round on screen: the orchestrator builds and publishes it and
        // posts its link in the chat, while the round stays up for review.
        if (step) pushLog(step, 'Claude artifact of the mockups requested');
        // Requested once per task: the page drops the button and shows the link bar instead.
        task.mockupArtifact = { requested: true, url: (task.mockupArtifact && task.mockupArtifact.url) || null };
      }
    }
  }

  // What "Create pull request" may act on: a task whose pipeline ended - completed or failed, since
  // the staged work of a failed one is often still worth a review - with no pull request open or on
  // its way yet. One that failed to open may be asked for again.
  const prReady = task => !!task.summary && !(task.pr && PR_OPEN.includes(task.pr.status));

  function copyCategory(fromId, toId, category) {
    const from = path.join(taskDir(fromId), category);
    let files;
    try {
      files = fs.readdirSync(from, { withFileTypes: true })
        .filter(e => e.isFile()).map(e => e.name);
    } catch (_e) {
      return [];
    }
    if (!files.length) return [];
    const to = path.join(taskDir(toId), category);
    fs.mkdirSync(to, { recursive: true });
    for (const n of files) fs.copyFileSync(path.join(from, n), path.join(to, n));
    return files;
  }

  // A pull request is the end of its task, and a run whose every sent task has ended is over
  // (run-status.cjs): resume-run.cjs and the session hooks read both off the file, so they are
  // kept in it - and taken back when a task is sent into a run that was over.
  function markFinished() {
    const now = new Date().toISOString();
    for (const t of state.tasks) {
      if (prOpen(t)) t.finishedAt = t.finishedAt || now;
      else delete t.finishedAt;
    }
    if (runFinished({ tasks: state.tasks })) state.finishedAt = state.finishedAt || now;
    else delete state.finishedAt;
  }

  function persist() {
    markFinished();
    fs.mkdirSync(sessionDir, { recursive: true });
    // Write-then-rename, never write in place: the file is rewritten on every
    // single state update, so a process killed mid-write would leave truncated
    // JSON — and the reader below treats unreadable JSON as "no state", which
    // silently restarts the whole pipeline at step 1. The rename is atomic
    // within the session dir, so the file is always one complete version.
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, stateFile);
  }

  function applyUpdate(body) {
    // Checked before anything is applied, so a rejected body changes nothing.
    const unknown = Object.keys(body).filter((k) => !STATE_FIELDS.has(k));
    if (unknown.length) {
      throw new Error(`unknown field(s) ${unknown.join(', ')} - expected one of ${[...STATE_FIELDS].join(', ')}`);
    }
    const task = findTask(body.taskId);
    if (!task) throw new Error(`unknown task ${body.taskId}`);
    const pr = body.pr === undefined ? undefined : prRecordOf(body.pr);
    // Every task works in a worktree of its own, the only task of a run too (SKILL.md step 4): the
    // project's checkout stays the user's - its branch, its index, its uncommitted work - and no
    // task may take it. A root another task holds is refused as well: two orchestrators given one
    // worktree path.
    if (body.root != null) {
      if (rootKey(body.root) === rootKey(projectDir)) {
        throw Object.assign(new Error(`root ${body.root} is the project's checkout - every task works in a worktree of its own`), { status: 409 });
      }
      const holder = state.tasks.find(t => t.id !== task.id && t.root && rootKey(t.root) === rootKey(body.root));
      if (holder) throw Object.assign(new Error(`root ${body.root} is task ${holder.id}'s`), { status: 409 });
    }
    // A chat line with nowhere to go used to vanish: the agent sees 200, the user sees
    // silence. The step is what the transcript hangs on, so its absence is an error.
    if (body.chat && body.step === undefined) throw new Error('chat requires step');
    if (body.step !== undefined) {
      const step = findStep(task, body.step);
      if (!step) throw new Error(`unknown step ${body.step}`);
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status)) throw new Error(`bad status ${body.status}`);
        step.status = body.status;
        // A step that finished, failed or went back to waiting has nothing left to resume. A
        // post that keeps it running leaves a Stop standing: the agent may still report
        // progress in the seconds before the orchestrator gets round to stopping it.
        if (body.status !== 'in_progress') delete step.stopped;
      }
      if (body.enabled !== undefined) step.enabled = !!body.enabled;
      if (body.progress !== undefined) step.progress = body.progress;
      // Through `text()`, like the step-1 form and the chat: `GET /api/state` re-sends
      // the WHOLE document to the browser once a second and `persist()` rewrites it on
      // every update, so one oversized post here is paid again every tick for the rest
      // of the run. A report is where that happens - an agent that pastes its findings
      // instead of a summary - and the marker is what tells the reader it was cut.
      if (body.currentOperation !== undefined) step.currentOperation = text(body.currentOperation);
      // `report` is nullable on purpose (null clears the panel), so the cap must not
      // turn that null into an empty string.
      if (body.report !== undefined) step.report = body.report == null ? null : text(body.report);
      if (body.chat) pushChat(step, body.chat);
      if (body.logEntry) pushLog(step, body.logEntry);
    }
    if (body.activeStep !== undefined) task.activeStep = body.activeStep;
    if (body.branch !== undefined) task.branch = String(body.branch);
    if (body.root !== undefined) task.root = body.root == null ? null : String(body.root);
    // The branch the task's branch was started from (SKILL.md step 4): the pull request's base.
    if (body.base !== undefined) task.base = body.base == null ? null : String(body.base);
    // The published Claude artifact of the mockups, updated with every round (step 3).
    if (body.mockupArtifact !== undefined) {
      task.mockupArtifact = { requested: true, url: body.mockupArtifact == null ? null : text(body.mockupArtifact) };
    }
    if (body.question !== undefined) {
      task.question = body.question;
      // A question asked anew is the fresh agent's own: the dropped one has done its work.
      if (body.question) for (const st of task.steps || []) delete st.droppedQuestion;
      // Monotonic, server-owned: the UI keys its re-render on this counter, so a
      // sub-agent that reuses a question id still gets a fresh, unlocked panel.
      task.questionSeq = (task.questionSeq || 0) + 1;
    }
    if (body.reviewSummary !== undefined) {
      // Server-owned, like the mockups' rev: the UI keys its re-render on it, so a
      // plan revised after feedback replaces the text on screen instead of leaving
      // the previous version under the gate. A caller may still pass one — the
      // tests and a resumed run do.
      task.reviewSummary = body.reviewSummary && {
        ...body.reviewSummary,
        rev: body.reviewSummary.rev !== undefined ? body.reviewSummary.rev
          : (task.reviewSeq = (task.reviewSeq || 0) + 1)
      };
    }
    if (body.mockupReview !== undefined) {
      // The revision counter lives here, not in the orchestrator: a repeated `rev`
      // would leave the panel locked on the previous round. A caller may still pass
      // one explicitly — the tests and a resumed run do. The conversation is NOT
      // here: it belongs to the step, so it outlives the panel being cleared and a
      // revision that sends the mockups round again.
      task.mockupReview = body.mockupReview && {
        ...body.mockupReview,
        rev: body.mockupReview.rev !== undefined ? body.mockupReview.rev
          : (task.mockupSeq = (task.mockupSeq || 0) + 1)
      };
    }
    // A gate means the agent ended its turn with something for the user, so a Stop that lost
    // the race to it has nothing left to interrupt.
    const gate = body.mockupReview ? MOCKUP_STEP
      : body.question || body.reviewSummary ? task.activeStep : null;
    if (gate != null && findStep(task, gate)) delete findStep(task, gate).stopped;
    // A review gate the user sent feedback to is hidden until the agent's next round
    // (`answered`, set by POST /api/answer). An agent that answers the feedback with a remark
    // only - `noted` - sends no new round, so the orchestrator hands the same one back.
    if (body.reopenGate) {
      if (task.reviewSummary) delete task.reviewSummary.answered;
      if (task.mockupReview) delete task.mockupReview.answered;
    }
    // The step-3 composer's own name for the same thing, kept so the mockup agent's
    // prompt needs no step number: it writes to step 3's chat like any other agent.
    if (body.mockupChat) {
      const step = findStep(task, MOCKUP_STEP);
      if (!step) throw new Error(`unknown step ${MOCKUP_STEP}`);
      pushChat(step, body.mockupChat);
    }
    if (body.summary !== undefined) task.summary = body.summary;
    // The language the user talks to the run in, named plainly (`Polish`). Run-wide and kept in
    // the state: a session that resumes or attaches has no conversation to read it from, and one
    // that guessed wrote English to a user whose briefs were rendered in Polish.
    if (body.language !== undefined) state.language = brief(body.language, 40);
    // The pull request the summary screen's "Create pull request" asked for, as the task's
    // orchestrator reports it: { status: 'created' | 'exists' | 'failed', url?, reason?, commit? }.
    if (pr !== undefined) task.pr = pr;
    persist();
  }

  // Signing the validation agent's Chrome tab in. The agent must never see the password - it may
  // not read auth.json, and whatever it types with a browser tool sits in its transcript - so it
  // could not sign in at all: the user was asked to do it by hand, twice in one run, each time a
  // wait until somebody came back to the keyboard. Now the PAGE fetches the credentials. The agent
  // asks for a ticket (same-origin, like every other call) and runs a snippet in its tab that
  // redeems it and fills the login form (chrome-login.cjs). A ticket is bound to the task's own
  // dev server - a port its processes.json records - lives two minutes and is spent by its
  // first use, whatever the outcome.
  const loginTickets = new Map();   // ticket -> { taskId, origins, expires }
  function loginOrigins(task, port) {
    let recorded = [];
    try {
      recorded = JSON.parse(fs.readFileSync(path.join(taskDir(task.id), 'processes.json'), 'utf8'));
    } catch { /* nothing started yet */ }
    if (!Array.isArray(recorded) || !recorded.some(p => p && Number(p.port) === port)) return null;
    return [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  }
  function redeemLogin(req, res, url) {
    const refuse = why => sendJson(res, 403, { error: why });
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) return refuse('cross-origin request refused');
    const key = url.searchParams.get('ticket') || '';
    const ticket = loginTickets.get(key);
    loginTickets.delete(key);
    if (!ticket || ticket.expires < Date.now() || ticket.taskId !== url.searchParams.get('taskId')) {
      return refuse('bad or expired ticket');
    }
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!ticket.origins.includes(origin)) return refuse('this ticket is for another origin');
    let auth;
    try {
      auth = JSON.parse(fs.readFileSync(path.join(taskDir(ticket.taskId), 'auth.json'), 'utf8'));
    } catch {
      return sendJson(res, 404, { error: 'no credentials saved for this task' });
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'access-control-allow-origin': origin, vary: 'Origin' });
    return res.end(JSON.stringify({ login: auth.login, password: auth.password }));
  }

  const answers = new Map();   // taskId -> queued answers
  const queuedAt = new WeakMap();   // a queued answer -> when it was queued
  const waiters = [];          // {taskId|null, waiterId|null, resolve, timer}
  // What a parked poll resolves with when a newer waiter of its task took the task over.
  const SUPERSEDED = Symbol('superseded');

  const queueFor = id => {
    if (!answers.has(id)) answers.set(id, []);
    return answers.get(id);
  };

  function pushAnswer(a) {
    // A waiter with no taskId is the orchestrator's event loop: it takes anything, so it
    // is served LAST. An answer carries the task it was written for, and the agent parked
    // on that task is the one that asked the question. Taking the first match let the
    // catch-all swallow it: the agent waited out its whole timeout and then re-polled
    // into an empty queue, because the answer had already been consumed elsewhere. The
    // user had watched it send, and the pipeline sat still with nothing to show why.
    let i = waiters.findIndex(w => w.taskId && w.taskId === a.taskId);
    if (i === -1) i = waiters.findIndex(w => !w.taskId);
    if (i !== -1) {
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(a);
      return;
    }
    queuedAt.set(a, Date.now());
    queueFor(a.taskId).push(a);
  }

  // A task nobody drives. The page showed `closed` in a chip of the side rail and nothing
  // else: a user who answered a question, or left a step running overnight, watched a pipeline
  // that looked busy and was dead - one run sat on "Creating the pull request" for a day, and
  // answers given to a closed session waited until somebody noticed the chip. Two cases are a
  // stall, both only with no live session behind the task: an answer that has waited longer than
  // a session takes to come back between two polls, and a step still `in_progress`. The page turns
  // either into a banner with the "Open session" button (GET /api/state `stalled`).
  const stallAnswerMs = opts.stallAnswerMs !== undefined ? opts.stallAnswerMs : 60 * 1000;
  function stalledOf(task) {
    if (!task.step1Submitted || task.finishedAt) return null;
    const status = orchestratorStatus(task);
    if (status !== 'closed' && status !== 'none') return null;
    const queue = answers.get(task.id) || [];
    const oldest = queue.length ? queuedAt.get(queue[0]) || 0 : 0;
    if (queue.length && Date.now() - oldest >= stallAnswerMs) {
      return { reason: 'answer', since: new Date(oldest).toISOString(), answers: queue.length };
    }
    if (!(task.steps || []).some(s => s.status === 'in_progress')) return null;
    const sign = live.get(task.id);
    return { reason: 'work', since: new Date((sign && sign.seen) || startedAt).toISOString(), answers: queue.length };
  }

  // The parked polls of a task's older waiters, ended for the one that took the task over.
  function retireWaiters(taskId, keep) {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.taskId !== taskId || !w.waiterId || w.waiterId === keep) continue;
      waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(SUPERSEDED);
    }
  }

  // A removed task must not leave a poll parked on it until its timeout expires.
  function releaseWaiters(taskId) {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].taskId !== taskId) continue;
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(null);
    }
  }

  function takeQueued(taskId) {
    if (taskId) {
      const q = answers.get(taskId);
      return q && q.length ? q.shift() : null;
    }
    // Unfiltered: task order, so the oldest task's backlog drains first.
    for (const t of state.tasks) {
      const q = answers.get(t.id);
      if (q && q.length) return q.shift();
    }
    return null;
  }

  // `sign` is the polled task's entry in `live`: while the poll is parked its orchestrator is
  // listening, and the moment the poll ends is when it was last seen.
  function popAnswer(taskId, waitMs, req, sign, waiterId = null) {
    const queued = takeQueued(taskId);
    if (queued) return Promise.resolve(queued);
    if (!waitMs) return Promise.resolve(null);
    return new Promise(resolve => {
      if (sign) sign.listening++;
      const waiter = { taskId: taskId || null, waiterId, timer: null, resolve: a => {
        if (sign) {
          sign.listening--;
          sign.seen = Date.now();
        }
        resolve(a);
      } };
      // A poll whose client is gone must not stay parked: pushAnswer picks the
      // first matching waiter, so a dead one would swallow the answer into a
      // closed socket instead of queueing it, and the next poll would find
      // nothing. The user sees the answer sent and the pipeline never moves.
      const drop = gone => {
        const i = waiters.indexOf(waiter);
        if (i === -1) return;
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        // Hung up mid-wait: a waiter does that only when it is killed, and a session that
        // ends takes its waiter with it. One that ran its poll out is between two polls.
        if (gone && sign) sign.gone = true;
        waiter.resolve(null);
      };
      waiter.timer = setTimeout(() => drop(false), waitMs);
      if (req) req.once('close', () => drop(true));
      waiters.push(waiter);
    });
  }

  // "Create pull request" is this server's own work: it starts the flow as a process of its own
  // (pr-flow.cjs) and looks at it until it left its result. No session has to be listening - until
  // 0.39 the button only left an answer for the task's orchestrator, and with none behind it (a
  // run resumed at its summary) the press was lost and `requested` then refused every later one.
  // `startPrFlow` is null in the tests, which must never commit or push; main() passes the real one.
  const startPrFlow = opts.startPrFlow || null;
  const settlePrFlow = opts.settlePrFlow || prFlow.settle;
  const prWatch = new Map();   // taskId -> timer
  function settlePr(task) {
    if (!task.pr || task.pr.status !== 'requested') return true;
    let result;
    try {
      result = settlePrFlow(taskDir(task.id));
    } catch (e) {
      result = { status: 'failed', reason: `the pull request flow left no readable result (${e.message}) - press "Try again"` };
    }
    if (!result) return false;
    task.pr = prRecordOf(prFlow.recordOf(result));
    persist();
    // The task's session, when one listens, says the outcome in its terminal - and after a red
    // gate it is the one the user asks for a fix.
    pushAnswer({ kind: 'summary', decision: 'pr_done', taskId: task.id, pr: task.pr });
    return true;
  }
  function watchPr(task) {
    if (prWatch.has(task.id)) return;
    const timer = setInterval(() => {
      const now = findTask(task.id);
      if (now && !settlePr(now)) return;
      clearInterval(timer);
      prWatch.delete(task.id);
    }, opts.prPollMs || PR_POLL_MS);
    if (timer.unref) timer.unref();
    prWatch.set(task.id, timer);
  }
  // A flow the server before this one started: still running (it is detached), ended with its
  // result on disk, or dead with its server - never a `requested` that stays for good.
  for (const t of state.tasks) {
    if (t.pr && t.pr.status === 'requested' && !settlePr(t)) watchPr(t);
  }

  const server = http.createServer(async (req, res) => {
    // Outside the try this was a way to kill the run from a browser address bar:
    // `GET ////` makes the URL parser throw, the async handler rejects, and an unhandled
    // rejection takes the process down with every task's state still open.
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (_e) {
      return sendJson(res, 400, { error: 'bad request line' });
    }
    // Since this server can open a terminal running Claude Code, a page from anywhere else
    // must not be able to call it. Whatever another site makes the browser send says so -
    // its Origin, or Sec-Fetch-Site - and a name rebound to 127.0.0.1 still arrives with its
    // own Host. The page itself may be reached from a link; it is only a page.
    // One route answers another origin: a task's own dev server redeeming a login ticket. It
    // checks its caller itself (redeemLogin).
    if (req.method === 'GET' && url.pathname === '/api/e2e-login') return redeemLogin(req, res, url);
    if (!sameOrigin(req, url)) return sendJson(res, 403, { error: 'cross-origin request refused' });
    try {
      if (req.method === 'GET' && url.pathname === '/api/state') {
        // projectKey is computed, never persisted: it follows the directory the
        // session lives in, so a moved project gets a new one rather than a stale one.
        // The models are the session's too, so a resumed run offers what it can spawn now.
        // So is the usage: per task, what its orchestrator's session has spent.
        const orchestrators = Object.fromEntries(state.tasks.map(t => [t.id, orchestratorView(t)]));
        const usage = Object.fromEntries(state.tasks.filter(t => t.orchestrator && t.orchestrator.session)
          .map(t => [t.id, readUsage(t.orchestrator.session)]));
        const stalled = Object.fromEntries(state.tasks.map(t => [t.id, stalledOf(t)]).filter(([, s]) => s));
        return sendJson(res, 200, { ...state, project: projectKey, models, orchestrators, usage, stalled });
      }
      if (req.method === 'POST' && url.pathname === '/api/state') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        try {
          applyUpdate(body);
        } catch (e) {
          return sendJson(res, e.status || 400, { error: e.message });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        if (body.kind === 'step1') {
          if (task.summary) {
            return sendJson(res, 409, { error: 'the task is finished - its requirements can no longer change' });
          }
          // The form is re-rendered from this on a revisit. Only the form's own
          // fields are kept: the whole state document is persisted on every write
          // and re-sent to the browser once a second, so anything else a client
          // sends would be paid for on every tick. Credentials never pass through
          // here — they go to /api/auth and only a flag comes back in the answer.
          const next = form(body);
          // A resubmission is a revision: what changed, and where the pipeline goes back to.
          const revision = task.step1Submitted && task.step1 ? revisionOf(task, task.step1, next) : null;
          const flow = revision ? revision.changed.filter(g => FLOW_GROUPS.includes(g)) : [];
          if (flow.length && implementing(task)) {
            return sendJson(res, 409, { error: `${FROZEN} (changed: ${flow.join(', ')})` });
          }
          task.step1 = next;
          task.step1Submitted = true;
          task.step1Touched = {};
          if (!revision || revision.changed.includes('branch')) task.branch = next.branch;
          applySwitches(task);
          if (revision && revision.restartAt) restartFrom(task, revision);
          persist();
          // The orchestrator gets the form as stored, not as sent: requirements.md is
          // written from it, and only the stored one has the description merged and the
          // review flags checked against what codeReview takes.
          pushAnswer({ kind: 'step1', ...task.step1, ...(revision ? { revision } : {}), taskId: task.id });
          // The first form of a task nobody orchestrates opens the session that will; the
          // answer waits in the queue for its first poll.
          if (!revision && !task.orchestrator && launcher) launchFor(task).catch(() => {});
          return sendJson(res, 200, revision ? { ok: true, revision } : { ok: true });
        }
        // The Stop button. It interrupts the agent and nothing else: the step keeps its status,
        // its gate and its transcript, and the page only says it was stopped. The flag stays
        // until the user sends that step something - which is what resumes the agent - or the
        // step moves on. The orchestrator stops the agent when the answer reaches it.
        if (body.kind === 'stop') {
          const step = findStep(task, Number(body.step));
          if (!step || !AGENT_STEPS.includes(step.id)) return sendJson(res, 400, { error: 'unknown step' });
          if (step.status !== 'in_progress') {
            return sendJson(res, 409, { error: `step ${step.id} is not running` });
          }
          if (step.stopped) return sendJson(res, 409, { error: `step ${step.id} is already stopped` });
          step.stopped = new Date().toISOString();
          pushLog(step, 'Stopped by the user');
          persist();
          pushAnswer({ kind: 'stop', step: step.id, taskId: task.id });
          return sendJson(res, 200, { ok: true });
        }
        // The × on a line the user wrote. It leaves the transcript at once, so a retry or a
        // spawn never hands it over, and the orchestrator tells the agent that may have read it.
        // Only the user's own lines: what an agent said is its record of the work.
        if (body.kind === 'delete') {
          const step = findStep(task, Number(body.step));
          if (!step) return sendJson(res, 400, { error: 'unknown step' });
          const i = (step.chat || []).findIndex(m => m.role === 'user' && m.id === Number(body.id));
          if (i === -1) return sendJson(res, 404, { error: `step ${step.id} has no message ${body.id} of yours` });
          const [line] = step.chat.splice(i, 1);
          persist();
          const answer = { kind: 'delete', step: step.id, id: line.id, text: line.text, taskId: task.id };
          if (line.attachments) {
            answer.attachments = line.attachments.map(n => path.join(taskDir(task.id), ATTACHMENTS, n));
          }
          // A stopped agent hears about it too, but it is not resumed by it: the flag stays.
          if (step.stopped) answer.afterStop = true;
          pushAnswer(answer);
          return sendJson(res, 200, { ok: true });
        }
        // The summary screen's "Create pull request", for the task on screen. The server stays up
        // and starts the flow itself (pr-flow.cjs): commit, push, pull request, then the task's
        // processes stopped and its worktree removed. The request file is what the flow runs from.
        if (body.kind === 'summary' && body.decision === 'create_pr') {
          if (!task.summary) {
            return sendJson(res, 409, { error: 'the task has not finished its pipeline - there is nothing to open a pull request for yet' });
          }
          if (!prReady(task)) {
            return sendJson(res, 409, { error: task.pr.status === 'requested'
              ? 'the pull request is already being created' : 'the pull request is already open' });
          }
          fs.mkdirSync(taskDir(task.id), { recursive: true });
          fs.writeFileSync(path.join(taskDir(task.id), PR_REQUEST_FILE), JSON.stringify({
            requestedAt: new Date().toISOString(), taskId: task.id, branch: task.branch, base: task.base || null,
            root: task.root || null, project: projectDir, commitMessage: (task.step1 && task.step1.commitMessage) || '',
            finalStatus: String(task.summary.finalStatus || ''),
            // A split task names its part branches after the form's branch, not the last part's.
            taskSplit: (task.step1 && task.step1.taskSplit) || '', splitBranch: (task.step1 && task.step1.branch) || ''
          }, null, 2));
          task.pr = { status: 'requested', at: new Date().toISOString() };
          persist();
          if (startPrFlow) {
            try {
              startPrFlow({ taskDir: taskDir(task.id) });
              watchPr(task);
            } catch (e) {
              task.pr = prRecordOf({ status: 'failed', reason: `the pull request flow did not start (${e.message})` });
              persist();
            }
          }
          return sendJson(res, 200, { ok: true, tasks: [task.id] });
        }
        // "Skip step" on a failure the pipeline may not go on from is refused here, with the
        // reason, instead of reaching the orchestrator as a decision nothing was done about.
        if (body.kind === 'decision' && body.decision === 'skip') {
          const why = unskippable(task, findStep(task, task.activeStep));
          if (why) return sendJson(res, 409, { error: why });
        }
        const attached = attachmentsOf(task, body.attachments);
        if (body.kind === 'mockup' && !findStep(task, MOCKUP_STEP)) {
          return sendJson(res, 400, { error: `unknown step ${MOCKUP_STEP}` });
        }
        // A message typed on a step that has no gate of its own: it goes to that step's
        // agent through the orchestrator, and into the step's transcript right now, so
        // the user sees it land without waiting for the poll to come round.
        if (body.kind === 'message') {
          const step = findStep(task, Number(body.step));
          if (!step) return sendJson(res, 400, { error: 'unknown step' });
          pushChat(step, { role: 'user', text: body.text, attachments: attached });
        }
        consumeGate(task, body, attached);
        // Whatever the user sends a stopped step is what resumes its agent: the flag goes, and
        // the answer says so, so the orchestrator can tell the agent it was cut off mid-work.
        const resumed = stoppedStepOf(task, body);
        if (resumed) delete resumed.stopped;
        persist();
        // The transcript keeps bare names for the thumbnails; the orchestrator gets the
        // absolute paths, which is what the agent it forwards them to can Read.
        const answer = { ...body, taskId: task.id };
        delete answer.attachments;
        delete answer.afterStop;
        if (resumed) answer.afterStop = true;
        if (attached.length) {
          answer.attachments = attached.map(n => path.join(taskDir(task.id), ATTACHMENTS, n));
        }
        pushAnswer(answer);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/answer') {
        const taskId = url.searchParams.get('taskId') || null;
        const task = taskId ? findTask(taskId) : null;
        if (taskId && !task) return sendJson(res, 400, { error: 'unknown task' });
        // A task's poll is its orchestrator's sign of life, and with a `session` it is also a
        // claim: the first session to poll a task orchestrates it. Another one is refused
        // while that one is alive - two would act on the same answers - and takes the task
        // over once it is not.
        let sign = null;
        if (task) {
          const session = url.searchParams.get('session') || null;
          sign = live.get(task.id) || { session: null, listening: 0, seen: 0, gone: false };
          if (session && sign.session && sign.session !== session && alive(sign)) {
            return sendJson(res, 409, { error: `task ${task.id} has an orchestrator of its own`, session: sign.session });
          }
          live.set(task.id, sign);
          Object.assign(sign, { seen: Date.now(), gone: false });
          if (session) sign.session = session;
          if (session && (!task.orchestrator || task.orchestrator.session !== session)) {
            if (!task.orchestrator) task.orchestrator = {};
            Object.assign(task.orchestrator, { session, claimedAt: new Date().toISOString(), launchError: null });
            persist();
          }
        }
        // The newest waiter of a task owns it (wait-answer.cjs): its first poll takes the task
        // over and ends the parked poll of the one before, whose next poll is turned away. An
        // older waiter nobody reads - started with its output thrown away, or left behind by a
        // session that ended - took the user's answer to a question with it, and the step sat
        // on "Processing answer…" with the orchestrator never told. A poll that names no waiter
        // (a drain, an older waiter) is served as before.
        const waiterId = task ? url.searchParams.get('waiter') : null;
        if (waiterId) {
          if (url.searchParams.get('takeover') === '1') {
            sign.waiter = waiterId;
            retireWaiters(task.id, waiterId);
          } else if (sign.waiter && sign.waiter !== waiterId) {
            return sendJson(res, 200, { answer: null, superseded: true });
          } else {
            sign.waiter = waiterId;
          }
        }
        // 300 s cap: long polls resolve instantly when an answer arrives, so a
        // high cap only reduces the number of empty polls while the user thinks.
        const waitS = Math.min(Math.max(parseInt(url.searchParams.get('wait') || '0', 10) || 0, 0), 300);
        const answer = await popAnswer(taskId, waitS * 1000, req, sign, waiterId);
        if (answer === SUPERSEDED) return sendJson(res, 200, { answer: null, superseded: true });
        return sendJson(res, 200, { answer });
      }
      if (req.method === 'GET' && url.pathname === '/api/orchestrator') {
        // What a session opened for a task reads first: where the run keeps its files, and
        // what the task's orchestrator looks like from here (SKILL.md, "Attach").
        const task = findTask(url.searchParams.get('taskId'));
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        const port = server.address().port;
        return sendJson(res, 200, { taskId: task.id, sessionDir: path.resolve(sessionDir), projectDir, port,
          command: manualCommand(task.id, port), language: state.language || '', ...orchestratorView(task) });
      }
      if (req.method === 'POST' && url.pathname === '/api/orchestrator/launch') {
        // The page's "Open" on a task whose orchestrator is gone, or never came up.
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        const status = orchestratorStatus(task);
        if (status === 'listening' || status === 'working') {
          return sendJson(res, 409, { error: `task ${task.id} already has an orchestrator (${status})` });
        }
        if (!launcher) {
          return sendJson(res, 200, { launched: false, command: manualCommand(task.id, server.address().port),
            cwd: projectDir, error: 'this server opens no terminals' });
        }
        return sendJson(res, 200, await launchFor(task));
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const src = body.copyFrom ? findTask(body.copyFrom) : null;
        if (body.copyFrom && !src) return sendJson(res, 400, { error: 'unknown task' });
        const task = taskState(`t${state.nextTaskId++}`);
        const v = body.values || {};
        const copied = Object.fromEntries(UPLOAD_CATEGORIES.map(cat => [cat, []]));
        if (src) {
          for (const cat of UPLOAD_CATEGORIES) copied[cat] = copyCategory(src.id, task.id, cat);
          const srcAuth = path.join(taskDir(src.id), 'auth.json');
          if (fs.existsSync(srcAuth)) {
            fs.mkdirSync(taskDir(task.id), { recursive: true });
            fs.copyFileSync(srcAuth, path.join(taskDir(task.id), 'auth.json'));
            task.authSaved = true;
          }
        }
        // The form fields come from the CALLER, never from `src`: the page holds a
        // half-typed version of the form the server has never seen, and copying the last
        // SUBMITTED one instead would silently drop whatever the user was in the middle
        // of writing. `src` is read for the two things only the server has - the uploaded
        // files and auth.json. The branch is dropped whatever the caller sent: two tasks
        // cannot share one, and an empty required field forces a deliberate name.
        task.step1 = form({ ...v, ...copied, branch: '', authProvided: task.authSaved });
        applySwitches(task);
        state.tasks.push(task);
        persist();
        return sendJson(res, 200, { id: task.id });
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/remove') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        if (state.tasks.length < 2) return sendJson(res, 400, { error: 'last task' });
        // Only a task whose pipeline never started: closing a running one would
        // orphan its agents and its branch. Step 1 sitting in_progress is just an
        // unsubmitted form, so the test is the submission, not that step's status.
        if (task.step1Submitted || !task.steps.slice(1).every(s => s.status === 'waiting')) {
          return sendJson(res, 400, { error: 'task already started' });
        }
        state.tasks = state.tasks.filter(t => t.id !== task.id);
        answers.delete(task.id);
        live.delete(task.id);
        releaseWaiters(task.id);
        try { fs.rmSync(taskDir(task.id), { recursive: true, force: true }); } catch {}
        persist();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        const attachment = body.category === ATTACHMENTS;
        if (!attachment && !UPLOAD_CATEGORIES.includes(body.category)) {
          return sendJson(res, 400, { error: 'bad category' });
        }
        const name = safeName(body.filename);
        if (!name) return sendJson(res, 400, { error: 'bad filename' });
        if ((attachment || body.category === IMAGES) && !isImage(name)) {
          return sendJson(res, 400, { error: `${body.category} are images only` });
        }
        if (!attachment && flowFrozen(task)) return sendJson(res, 409, { error: FROZEN });
        const destDir = path.join(taskDir(task.id), body.category);
        fs.mkdirSync(destDir, { recursive: true });
        const data = Buffer.from(String(body.dataBase64 || ''), 'base64');
        if (attachment) {
          // Every message keeps its own copy: two screenshots called image.png, sent a
          // round apart, must not leave the first message pointing at the second picture.
          let n = 1;
          while (fs.existsSync(path.join(destDir, `${n}-${name}`))) n++;
          const stored = `${n}-${name}`;
          fs.writeFileSync(path.join(destDir, stored), data);
          return sendJson(res, 200, { ok: true, path: path.join(destDir, stored), name: stored });
        }
        const dest = path.join(destDir, name);
        let previous = null;
        try { previous = fs.readFileSync(dest); } catch { /* a new file */ }
        fs.writeFileSync(dest, data);
        // The same file picked again is no change; the same name with new bytes is.
        if (!previous || !previous.equals(data)) touch(task, body.category, name, previous ? 'replaced' : 'added');
        persist();
        return sendJson(res, 200, { ok: true, path: dest, name });
      }
      if (req.method === 'POST' && url.pathname === '/api/upload/remove') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        if (!UPLOAD_CATEGORIES.includes(body.category)) {
          return sendJson(res, 400, { error: 'bad category' });
        }
        const name = safeName(body.filename);
        if (!name) return sendJson(res, 400, { error: 'bad filename' });
        if (flowFrozen(task)) return sendJson(res, 409, { error: FROZEN });
        const file = path.join(taskDir(task.id), body.category, name);
        const existed = fs.existsSync(file);
        try {
          fs.rmSync(file, { force: true });
        } catch {}
        // The form lists files from step1, so the record must follow the disk.
        const listed = task.step1 && task.step1[body.category];
        if (existed || (Array.isArray(listed) && listed.includes(name))) {
          touch(task, body.category, name, 'removed');
        }
        if (Array.isArray(listed)) task.step1[body.category] = listed.filter(n => n !== name);
        persist();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        const login = String(body.login || '').trim();
        const password = String(body.password || '');
        if (!login || !password.trim()) {
          return sendJson(res, 400, { error: 'login and password are required' });
        }
        fs.mkdirSync(taskDir(task.id), { recursive: true });
        // Write-only secret: the page that sent it can never read it back, and agents never
        // read the file - checks.cjs does, for the tests. The one way out over HTTP is a
        // single-use ticket for the task's own dev-server origin (/api/e2e-login).
        const authFile = path.join(taskDir(task.id), 'auth.json');
        const secret = JSON.stringify({ login, password });
        let previous = null;
        try { previous = fs.readFileSync(authFile, 'utf8'); } catch { /* none yet */ }
        fs.writeFileSync(authFile, secret, { mode: 0o600 });
        // Remembered credentials are sent again with every submission; only new ones are
        // a change. The flag says THAT they changed - never what they are.
        if (task.step1Submitted && previous !== secret) {
          task.step1Touched = { ...(task.step1Touched || {}), auth: true };
        }
        task.authSaved = true;
        persist();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/e2e-login/ticket') {
        // A ticket for the task's Chrome tab to fetch the E2E login with (see loginTickets).
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        if (!fs.existsSync(path.join(taskDir(task.id), 'auth.json'))) {
          return sendJson(res, 404, { error: 'no credentials saved for this task' });
        }
        const port = Number(body.port);
        const origins = Number.isInteger(port) ? loginOrigins(task, port) : null;
        if (!origins) {
          return sendJson(res, 409, { error: `port ${brief(body.port, 20)} is not a process this task started (task-processes.cjs start)` });
        }
        const now = Date.now();
        for (const [key, t] of loginTickets) if (t.expires < now) loginTickets.delete(key);
        const ticket = crypto.randomBytes(24).toString('hex');
        loginTickets.set(ticket, { taskId: task.id, origins, expires: now + LOGIN_TICKET_MS });
        return sendJson(res, 200, { ticket, expiresInMs: LOGIN_TICKET_MS });
      }
      if (req.method === 'POST' && url.pathname === '/api/shutdown') {
        // The run is closed - offered for resume no more - when the user says so (`close`, the
        // page's "Close run" and `resume-run.cjs --close`), and when nothing of it is in progress:
        // every task that was sent stands at its summary or has its pull request. Until 0.39 a run
        // shut down mid-way was offered at every start for fourteen days with no way to say "no".
        const body = JSON.parse(await readBody(req, res) || '{}');
        const sent = state.tasks.filter(t => t.step1Submitted);
        if (body.close === true || (sent.length > 0 && sent.every(t => !!t.summary || taskFinished(t)))) {
          state.closedAt = new Date().toISOString();
          persist();
        }
        // Credentials must not outlive the pipeline: best-effort wipe on shutdown.
        for (const t of state.tasks) {
          try { fs.rmSync(path.join(taskDir(t.id), 'auth.json'), { force: true }); } catch {}
        }
        // And neither does the pid. `server.json` is what a launcher reads to find the
        // instance it must stop, so leaving it behind after a clean exit advertises a
        // pid the OS is free to hand to something else - and the next launcher run then
        // aims a kill at whatever inherited it. The launchers check what they are about
        // to stop, but the file has no business outliving the process it describes.
        try { fs.rmSync(path.join(path.resolve(sessionDir), 'server.json'), { force: true }); } catch {}
        // Flush the response first, then close; keep-alive sockets would
        // otherwise hold the server open, so force-close them.
        res.on('finish', () => setImmediate(() => {
          server.close(() => { if (opts.onShutdown) opts.onShutdown(); });
          if (server.closeAllConnections) server.closeAllConnections();
        }));
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/mockoon') {
        // Read-only window onto the task's mockoon.json, served verbatim: the step-7
        // agent writes the environment to disk and the browser copies it from here,
        // so the JSON never passes through the orchestrator's context.
        const task = findTask(url.searchParams.get('taskId'));
        if (!task) return sendJson(res, 404, { error: 'not found' });
        let data;
        try {
          data = fs.readFileSync(path.join(taskDir(task.id), MOCKOON_FILE));
        } catch (_e) {
          return sendJson(res, 404, { error: 'not found' });
        }
        // no-store: a regenerated environment must never be served from cache.
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'
        });
        return res.end(data);
      }
      if (req.method === 'GET' && url.pathname === '/api/story') {
        // The same window onto the task's story.md: the step-8 agent writes the story and
        // the browser shows and copies it from here. Plain text, so a story that happens
        // to hold markup is shown as written and never rendered.
        const task = findTask(url.searchParams.get('taskId'));
        if (!task) return sendJson(res, 404, { error: 'not found' });
        let data;
        try {
          data = fs.readFileSync(path.join(taskDir(task.id), STORY_FILE));
        } catch (_e) {
          return sendJson(res, 404, { error: 'not found' });
        }
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'
        });
        return res.end(data);
      }
      if (req.method === 'GET' && url.pathname === '/api/review-flags') {
        // Asked once, when the page opens; see readReviewFlags. An unreadable skill
        // leaves the runs without switches, never without runs.
        return sendJson(res, 200, {
          flags: readReviewFlags() || [], defaultRuns: defaultReviewRuns(),
          defaultFinalRuns: defaultFinalReviewRuns(), maxRuns: MAX_REVIEW_RUNS
        });
      }
      if (req.method === 'GET' && url.pathname.startsWith(`/${MOCKUP_DIR}/`)) {
        // Read-only window into one task's generated-mockups for the review iframe.
        // Only <taskId>/<bare filename with a known extension> is served, so the
        // route can never walk out of the task dir or hand back auth.json.
        let parts;
        try {
          parts = decodeURIComponent(url.pathname.slice(MOCKUP_DIR.length + 2))
            .replace(/\\/g, '/').split('/');
        } catch (_e) {
          return sendJson(res, 400, { error: 'bad path' });
        }
        if (parts.length !== 2 || !findTask(parts[0])) {
          return sendJson(res, 404, { error: 'not found' });
        }
        const name = parts[1];
        const type = MOCKUP_TYPES[path.extname(name).toLowerCase()];
        if (!type || name.startsWith('.') || name !== path.basename(name)) {
          return sendJson(res, 404, { error: 'not found' });
        }
        let data;
        try {
          data = fs.readFileSync(path.join(taskDir(parts[0]), MOCKUP_DIR, name));
        } catch (_e) {
          return sendJson(res, 404, { error: 'not found' });
        }
        // no-store: the agent rewrites the same filenames between chat rounds.
        // The mockup instruction requires a self-contained screen - inline CSS and JS,
        // images as data: URIs, no CDN and no web fonts - and justifies it by saying the
        // preview simply renders an external reference as a gap. A sandbox alone does not
        // do that: it isolates the origin but still lets the request out, so on a connected
        // machine the CDN font loads and the author sees nothing wrong. The policy below is
        // what makes the promise true, and it permits exactly what the instruction asks for.
        res.writeHead(200, {
          'content-type': type,
          'cache-control': 'no-store',
          'content-security-policy': [
            "default-src 'self' data:",
            "script-src 'self' 'unsafe-inline' data:",
            "style-src 'self' 'unsafe-inline' data:",
            "img-src 'self' data:",
            "font-src 'self' data:",
            "connect-src 'none'",
          ].join('; '),
          // A font is fetched in CORS mode, and the sandboxed preview asks with `Origin: null`.
          ...(type.startsWith('font/') ? { 'access-control-allow-origin': '*' } : {}),
        });
        return res.end(data);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/uploads/')) {
        // Thumbnails of the images uploaded with the form or attached to a message: only
        // <taskId>/<category>/<bare image name>, so the route never reaches auth.json or
        // leaves the task dir.
        let parts;
        try {
          parts = decodeURIComponent(url.pathname.slice('/uploads/'.length)).replace(/\\/g, '/').split('/');
        } catch (_e) {
          return sendJson(res, 400, { error: 'bad path' });
        }
        const [id, category, name = ''] = parts;
        const type = IMAGE_TYPES[path.extname(name).toLowerCase()];
        if (parts.length !== 3 || !type || !findTask(id) || name.startsWith('.') || safeName(name) !== name
          || ![...UPLOAD_CATEGORIES, ATTACHMENTS].includes(category)) {
          return sendJson(res, 404, { error: 'not found' });
        }
        let data;
        try {
          data = fs.readFileSync(path.join(taskDir(id), category, name));
        } catch (_e) {
          return sendJson(res, 404, { error: 'not found' });
        }
        // An uploaded SVG opened on its own would otherwise run whatever script it holds
        // on this origin, next to the API.
        res.writeHead(200, {
          'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        });
        return res.end(data);
      }
      if (req.method === 'POST' && url.pathname === '/api/open-folder') {
        const body = JSON.parse(await readBody(req, res) || '{}');
        const task = findTask(body.taskId);
        if (!task) return sendJson(res, 400, { error: 'unknown task' });
        if (!OPEN_FOLDERS.includes(body.folder)) return sendJson(res, 400, { error: 'bad folder' });
        const dir = path.join(taskDir(task.id), body.folder);
        let entries = [];
        try { entries = fs.readdirSync(dir); } catch { /* not written yet */ }
        if (!entries.length) return sendJson(res, 404, { error: 'the folder is empty or does not exist yet' });
        try {
          openFolder(dir);
        } catch (e) {
          return sendJson(res, 500, { error: `could not open ${dir}: ${e.message}`, path: dir });
        }
        return sendJson(res, 200, { ok: true, path: dir });
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(__dirname, 'ui', 'index.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      // A route that already answered - the size cap replies 413 and then rejects - must
      // not be answered twice: writing a second response throws ERR_HTTP_HEADERS_SENT and
      // takes the whole server down with it, turning one refused upload into a dead run.
      if (res.headersSent) return res.end();
      // A body that will not parse is the caller's mistake, not this server's: answering
      // 500 tells the page the run broke when the truth is that it sent something bad.
      if (e instanceof SyntaxError) return sendJson(res, 400, { error: `malformed JSON body: ${e.message}` });
      return sendJson(res, 500, { error: e.message });
    }
  });

  return { server, getState: () => state };
}

function main() {
  const args = process.argv.slice(2);
  const get = flag => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const sessionDir = get('--session-dir');
  if (!sessionDir) {
    console.error('usage: node server.cjs --session-dir <dir> [--port <n>] [--project <dir>] [--orphaned]');
    process.exit(1);
  }
  // The project is where every task's own orchestrator is started; the launchers pass the
  // directory they were run from, which is the one the run's first session works in.
  const app = createApp(path.resolve(sessionDir), { onShutdown: () => process.exit(0),
    project: get('--project'), launchOrchestrator, startPrFlow: prFlow.start, orphaned: args.includes('--orphaned') });
  // `--port 0` (the tests) still means "any free port"; everything else defaults to
  // the preferred one.
  const arg = get('--port');
  const port = arg === undefined ? DEFAULT_PORT : parseInt(arg, 10) || 0;
  // server.json is the one record of the port actually bound: the launchers print it and open
  // the browser on it, resume-run.cjs and the session hooks reconnect through it, and the
  // orchestrator hands it to every sub-agent - so a move to another port reaches all of them.
  const announce = actual => {
    fs.mkdirSync(path.resolve(sessionDir), { recursive: true });
    fs.writeFileSync(path.join(path.resolve(sessionDir), 'server.json'),
      JSON.stringify({ port: actual, pid: process.pid }));
    console.log(JSON.stringify({ port: actual }));
  };
  listenWithFallback(app.server, port).then(actual => {
    if (port && actual !== port) {
      console.error(`port ${port} is already in use - another stepper (or another program) is on it; `
        + `this stepper listens on ${actual} instead.`);
    }
    announce(actual);
  }, e => {
    console.error(`the stepper could not listen: ${e.message}`);
    process.exit(1);
  });
}

// Listens on `preferred` when it can, else on the next free port after it, else on any port the
// OS hands out; resolves with the port bound. Only the preferred port is retried: a predecessor
// killed a moment ago can still hold its socket, while a port after it that is taken is simply
// someone else's.
function listenWithFallback(server, preferred, { retries = PORT_RETRIES, retryMs = PORT_RETRY_MS,
  span = PORT_SPAN, host = '127.0.0.1' } = {}) {
  const ports = preferred > 0
    ? Array.from({ length: span + 1 }, (_, i) => preferred + i).filter(p => p < 65536) : [];
  ports.push(0);
  return new Promise((resolve, reject) => {
    let at = 0;
    let left = retries;
    const attempt = () => server.listen(ports[at], host);
    const onError = e => {
      if (!PORT_TAKEN.has(e.code) || at >= ports.length - 1) {
        server.off('listening', onListening);
        server.off('error', onError);
        return reject(e);
      }
      if (at === 0 && e.code === 'EADDRINUSE' && left-- > 0) return setTimeout(attempt, retryMs);
      at += 1;
      attempt();
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    // Registered once for every attempt, so a retry stacks no listener and warns of no leak.
    server.on('error', onError);
    server.once('listening', onListening);
    attempt();
  });
}

module.exports = { createApp, initialState, taskState, nextStepOf, unskippable, listenWithFallback,
  MOCKUP_DIR, MOCKUP_TYPES, SCREENSHOT_DIR };
if (require.main === module) main();
