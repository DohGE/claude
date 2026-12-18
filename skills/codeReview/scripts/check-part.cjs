#!/usr/bin/env node
'use strict';

// Deterministic check of the part files a codeReview run writes (references/walk.md Step 3 point 4),
// against the context that planned them. Two entry points share one set of rules:
// - PreToolUse hook (no arguments): stdin carries a Write or Edit call. A `<stem>.partNN.md`
//   whose `<stem>.md` is a target of a run's `.review-context-*.json` is checked BEFORE
//   it lands, and exit 2 hands the problems back while that file's walk is still in front of
//   the reviewer. Anything else, and any failure of the checker itself, exits 0: a broken
//   check must never stop a Write.
// - Assembly (`--context=<contextPath> --report=<reportPath>`): every part on disk again, plus
//   what only the whole set shows - a file without a part, a numbering the shell glob would
//   put out of order, a clean target without its closing line. Exit 1 keeps the parts.
// Everything checked here is something the report format already demanded and nothing read
// back: a bare `OK`, a verdict deferred to another item, an OK whose lines answer thirty items
// at once or span the whole file, a violation ticked with no finding behind it, a gate closed
// for an instruction that has none, one finding carrying several items of one checklist or one
// file's defect split across two. Each of those passed the renderer, and each one hid a
// finding or doubled one.
// The file's bundle (facts.json, written with it by review-context.cjs) adds what the repository
// shows: an OK has to answer every line a FAKT, WSKAZÓWKA or SONDA points at, and a FAKT only
// yields to a reason. A refused part is kept as a draft in the work folder - fixed with Edit and
// moved into place by `--promote=<draft>` (review-hooks.cjs does it after the Edit) - and a part
// written within 2 s of the one before it is refused unless both are files of one batch
// (`target.batches`), so each part, or each batch of light files, is its own response. The
// rulebook's own rules (facts.json `rules`) add three: a prepared NIEZWERYFIKOWANE is never
// answered OK, a cross-file finding never repeats one a file's part reports, and at the assembly
// every finding takes the fixed severity of the items it names. The hook also refuses a shell
// command that prints a reviewed file: that text reaches the reviewer compressed and without
// Read's line numbers.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const render = require('./render-report.cjs');
const layout = require('./review-context.cjs');
const bundle = require('./review-bundle.cjs');
const rulebook = require('./rulebook.cjs');

const rePartName = /^(.*)\.part(\d+)\.md$/i;
const reContextName = /^\.review-context-[a-z]+\.json$/;
// The verdict is the first `— WORD` after the address: the label before it is the reviewer's
// own two to six words, the text after it the evidence or the reason.
const reVerdict = /(?:^|\s)[—–-]\s*(OK|NARUSZENIE|BRAMKA|NIEZWERYFIKOWANE)(?![\p{L}\p{N}_])/u;
const reAddress = /[a-z0-9][a-z0-9-]*#\d+/i;
// FIXED IDENTIFIERS (references/walk.md Step 3 point 4), matched here word for word: translated, each one
// reads as missing and every verdict carrying it is refused.
// - The one evidence an OK may give instead of lines.
const noOccurrence = 'brak wystąpień';
// - What an OK says when a FAKT of its bundle does not break its item, and the answer to the
//   bundle's second question (review-bundle.cjs prints the question with the same words).
const factNotApplicable = 'fakt nie dotyczy:';
// - The evidence of an item a static check settled (review-bundle.cjs staticClean): an absence too.
const staticClean = bundle.staticClean;
const isAbsence = (text) => { const t = String(text).toLowerCase(); return t.includes(noOccurrence) || t.includes(staticClean); };
const secondAnswer = bundle.linePrefix.second;
// - The three things a NIEZWERYFIKOWANE may lack: a tool that was not run, a file outside the
//   review, data only the running application has.
const unverifiedReasons = ['narzędzie:', 'poza recenzją:', 'działająca aplikacja:'];
// The two of them no static review can answer: the coverage counts such an item as walked.
const runtimeReasons = [unverifiedReasons[0], unverifiedReasons[2]];
// - The cross-file part's block answering, once for the target, each item left [ ] in
//   `unverifiedMinFiles` files or more.
const reUnverifiedOpen = render.reUnverifiedOpen;
const unverifiedMinFiles = bundle.unverifiedMinFiles;
// An OK whose lines cover this share of a file at least this long cites the file, not the
// place its verdict was read from. Below fifty lines half of a file IS the subject of a rule
// about its one function, guard or interface: about 60 of a month's 430 refusals were such
// files of 21-44 lines, each costing the walker three turns (2026-11-12..12-11).
const wholeFileShare = 0.5;
const wholeFileMinLines = 50;
// A range of items under one OK is split into a line per item, with the same evidence, when
// that evidence is this narrow: at most this many lines per item (and never fewer than three).
const sharedOkLinesPerItem = 2;
const maxListed = 40;
// Parts written closer together than this came from one response - allowed within one batch.
const partGapMs = 2000;
const noRules = { severity: {}, sameAs: {}, prepared: {}, noSpec: [], handoff: {}, companion: {}, severityInSpec: {} };
// The note on a part written in the response of the part before it: it lands, with this note -
// refused, it came back unchanged one response later (5 of 32 refusals of a 188-file run, 2026-10-30).
const timingRefusal = 'jedna część na odpowiedź';
// The problem of a part whose earlier part of the window is not on disk yet: its draft waits and
// lands by itself once that part does (review-hooks.cjs, promoteLater).
const missingRefusal = 'najpierw brakujące wcześniejsze części';
// Read cuts a line longer than this; `sed -n '<N>p'` is how the rest of it is seen.
const readLineLimit = 2000;

function pathKey(file) {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

function pad(number, digits) {
  return String(number).padStart(digits, '0');
}

// Whether files `a` and `b` are walked in one response: review-context.cjs lists every batch of
// two or more consecutive light files as [first, last].
function sameBatch(target, a, b) {
  return (target.batches || []).some(([first, last]) => a >= first && a <= last && b >= first && b <= last);
}

// The window file `k` is walked in, as [first, last] (review-context.cjs `target.windows`); a
// target walked without windows is one. Windows run side by side (`target.parallel`), each walker
// writing its own files in order: the order and the one-response gap hold within a window.
function windowOf(target, k) {
  const window = (target.windows || []).find((w) => w && Array.isArray(w.files) && k >= w.files[0] && k <= w.files[1]);
  return window ? window.files : [1, (target.files || []).length];
}

// Where numbers past a file's end most likely came from: another file of the same window long
// enough to hold them (its content read in the same message), or the file's own diff. 47 of 178
// part Writes of a 174-file run were refused, most of them for such numbers (2026-11-02): the
// refusal names the file the walker mixed up, so one fix lands the part.
function beyondHint(target, number, highest, lineCount) {
  if (!target || !Number.isInteger(number) || !highest) return '';
  const files = target.files || [];
  const [first, last] = windowOf(target, number);
  const fits = [];
  for (let k = first; k <= last; k++) {
    if (k === number || !files[k - 1]) continue;
    const count = lineCount(files[k - 1]);
    if (count && count >= highest) fits.push(`${files[k - 1].path} (${count} linii)`);
  }
  const own = files[number - 1];
  let diffLines = null;
  try {
    if (own && own.diffPath) diffLines = fs.readFileSync(own.diffPath, 'utf8').split('\n').length;
  } catch {}
  const hints = [];
  if (fits.length) hints.push(`te numery mieści ${fits.slice(0, 2).join(' i ')} z tego samego okna - sprawdź, czy nie pochodzą z jego Read`);
  if (diffLines && diffLines >= highest) hints.push(`albo z numeracji diffu (${diffLines} linii), która nie jest numeracją treści`);
  return hints.length ? ` Wskazówka: ${hints.join(', ')}.` : '';
}

function rulesOf(facts) {
  const rules = facts && facts.rules;
  return rules ? { ...noRules, ...rules } : noRules;
}

// The lines a Linia field names - `12`, `L12-18`, lists of them; text in parentheses is a note.
function lineSet(value) {
  const lines = new Set();
  const text = String(value || '').replace(/\([^()]*\)/g, ' ');
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])L?(\d+)(?:\s*[-–]\s*L?(\d+))?(?![\p{L}\p{N}])/gu)) {
    const from = Number(m[1]);
    const to = Math.max(from, Number(m[2] || from));
    if (to - from > 5000) continue;
    for (let k = from; k <= to; k++) lines.add(k);
  }
  return lines;
}

function addressesOf(finding) {
  return (finding.tags || []).filter((tag) => tag.address).map((tag) => `${tag.address.id}#${tag.address.n}`);
}

// A finding saying a spec must not exist and test-coverage findings asking that spec, or its
// source, for more tests cannot both stand: across all sections of the assembled report.
function noSpecConflicts(sections, rules) {
  const noSpec = new Set((rules && rules.noSpec) || []);
  if (noSpec.size === 0) return [];
  const sourceOf = (p) => p.replace(/\.spec(\.[cm]?[jt]sx?)$/, '$1').replace(/\/tests?\/([^/]+)$/, '/$1');
  const coverage = new Map();
  for (const section of sections) {
    if (!section.findings.some((finding) => addressesOf(finding).some((a) => a.startsWith('test-coverage#')))) continue;
    for (const p of [section.path, sourceOf(section.path)]) coverage.set(p, [...(coverage.get(p) || []), section.path]);
  }
  const problems = [];
  for (const section of sections) {
    if (!/\.spec\.[cm]?[jt]sx?$/.test(section.path)) continue;
    const said = [...new Set(section.findings.flatMap(addressesOf).filter((a) => noSpec.has(a)))];
    const against = [...new Set([...(coverage.get(section.path) || []), ...(coverage.get(sourceOf(section.path)) || [])])];
    if (said.length === 0 || against.length === 0) continue;
    problems.push(`${section.path}: ${compact(said)} mówi, że ten spec nie powinien istnieć, a znaleziska test-coverage w ${against.join(', ')} żądają od niego (lub jego źródła) kolejnych testów - zostaw jedno z nich albo uzasadnij oba.`);
  }
  return problems;
}

// A part as the renderer reads it, under a header it lacks.
function partReport(text) {
  return render.parseReport(`# Code Review: part | 2000-01-01 00:00\n${text}`);
}

// `general#1-3,#5, component#2`: one line however many items a message names.
function compact(addresses) {
  const byId = new Map();
  for (const address of addresses) {
    const [id, n] = address.split('#');
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(Number(n));
  }
  return [...byId].map(([id, numbers]) => {
    const runs = [];
    for (const n of numbers.sort((a, b) => a - b)) {
      const last = runs[runs.length - 1];
      if (last && n === last[1] + 1) last[1] = n;
      else runs.push([n, n]);
    }
    return `${id}#${runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',#')}`;
  }).join(', ');
}

function listParts(numbers, target, digits) {
  const shown = numbers.slice(0, 5).map((k) => `part${pad(k, digits)} (${target.files[k - 1].path})`);
  return shown.join(', ') + (numbers.length > shown.length ? `, … (${numbers.length} razem)` : '');
}

function numbersIn(value) {
  return (String(value || '').replace(/\([^()]*\)/g, ' ').match(/\d+/g) || []).map(Number);
}

// The line spans an OK's evidence cites: `L12`, `L12-18` and a bare `12-18`. A bare single
// number is left out - in evidence it is as often a size or a count (`24×24 px`) as a line.
function citedSpans(value) {
  const spans = [];
  const re = /(?<![\p{L}\p{N}])(?:L(\d+)(?:\s*[-–]\s*L?(\d+))?|(\d+)\s*[-–]\s*L?(\d+))(?![\p{L}\p{N}])/gu;
  for (const m of String(value).matchAll(re)) {
    const from = Number(m[1] || m[3]);
    spans.push([from, Math.max(from, Number(m[2] || m[4] || from))]);
  }
  return spans;
}

// Where a path a verdict names is looked up, in this order: the reviewed file's folder, the fact
// root (the folder the bundle's paths are relative to), the project root.
// `snapshot` (the target's snapshotDir) is the reviewed revision: a spec the branch adds is there,
// not in the checkout - a branch review run from master refused `OK (tests/x.spec.ts)` for every
// new spec (2026-11-02). The checkout is asked second, for what the snapshot leaves out.
function pathFinder(context, file, root, factRoot, snapshot = null) {
  const known = new Set((context.targets || []).flatMap((t) => (t.files || []).map((f) => f.path)));
  const bases = [...new Set([file ? path.posix.dirname(file.path) : '.', factRoot || '.', '.'])];
  const candidatesOf = (token) => bases
    .map((base) => path.posix.normalize(path.posix.join(base, token)).replace(/\/+$/, '') || '.')
    .filter((candidate) => candidate !== '..' && !candidate.startsWith('../'));
  const roots = [snapshot, root].filter(Boolean);
  const statOf = (candidate) => {
    for (const base of roots) {
      try {
        return fs.statSync(path.resolve(base, candidate));
      } catch {}
    }
    return null;
  };
  return {
    // The file an OK's evidence names when the requirement is met outside the reviewed file - its
    // spec, the route that provides its facade - provided it exists: one of the review's files,
    // or one on disk.
    named(value) {
      for (const token of String(value).match(/[\w@+~.-]*(?:\/[\w@+~.-]+)*\.[A-Za-z][\w-]*/g) || []) {
        for (const candidate of candidatesOf(token)) {
          if (file && candidate === file.path) continue;
          if (known.has(candidate)) return candidate;
          const stat = statOf(candidate);
          if (stat && stat.isFile()) return candidate;
        }
      }
      return null;
    },
    // What a `poza recenzją: <path>` reason names: the first candidate that exists, and whether
    // the review holds it - a reviewed file, or a folder with one inside. Null when none exists.
    outside(token) {
      for (const candidate of candidatesOf(token)) {
        const inside = (p) => candidate === '.' || p === candidate || p.startsWith(`${candidate}/`);
        if (known.has(candidate)) return { path: candidate, reviewed: true };
        const stat = statOf(candidate);
        if (stat) return { path: candidate, reviewed: stat.isDirectory() && [...known].some(inside) };
      }
      return null;
    },
  };
}

// The path at the head of a reason: quotes and backticks dropped, a `:12` or `:3-9` line suffix
// and closing punctuation cut off.
function leadingPath(text) {
  const m = String(text).trim().match(/^[`'"]?([^\s`'",;()]+)/);
  return m ? m[1].replace(/:\d+(?:-\d+)?$/, '').replace(/[.:]+$/, '') : '';
}

function lineCountOf(file) {
  if (!file || !file.contentPath) return null;
  try {
    const text = fs.readFileSync(file.contentPath, 'utf8');
    const count = text.split('\n').length;
    return text.endsWith('\n') ? count - 1 : count;
  } catch {
    return null;
  }
}

function memoLineCount() {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file.path)) cache.set(file.path, lineCountOf(file));
    return cache.get(file.path);
  };
}

function hasFinding(text) {
  return text !== null && String(text).split(/\r?\n/).some((line) => render.reSeverity.test(line.trim()));
}

// Every `<id>#<n>` the file's plan hands it - what its block has to cover exactly once.
function planItems(context, file) {
  // A file no kind describes has nothing to tick.
  if (file.plan === null) return new Set();
  const plan = (context.checklistPlans || [])[file.plan];
  if (!plan || !Array.isArray(plan.checklist)) return null;
  const items = new Set();
  for (const entry of plan.checklist) {
    const at = String(entry).lastIndexOf(':');
    const id = String(entry).slice(0, at);
    for (const n of render.expandItemSpec(String(entry).slice(at + 1)) || []) items.add(`${id}#${n}`);
  }
  return items;
}

// The checklist lines, `<!-- unverified:` lines and coverage markers of one part, read line by
// line the way `parseReport` reads them - it keeps the ticks per item, the checks below need
// them per line. The renderer swallows an unverified block like any other comment.
function scanPart(text) {
  const markers = [];
  const blocks = [];
  const unverified = [];
  const questions = [];
  let block = null;
  String(text).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (block) {
      const end = line.indexOf('-->');
      const content = (end === -1 ? line : line.slice(0, end)).trim();
      const item = content ? content.match(render.reChecklistItem) : null;
      if (item) {
        block.lines.push({
          lineNo: i + 1, ticked: item[1] !== ' ', id: item[2], spec: item[3],
          numbers: render.expandItemSpec(item[3]), rest: item[4].trim(),
        });
      }
      if (end !== -1) block = null;
      return;
    }
    const open = line.match(render.reChecklistOpen);
    if (open) {
      block = { path: open[1], lines: [] };
      blocks.push(block);
      return;
    }
    const across = line.match(reUnverifiedOpen);
    if (across) {
      unverified.push({ lineNo: i + 1, lines: [] });
      block = across[1] ? null : unverified[unverified.length - 1];
      return;
    }
    const asked = line.match(render.reQuestionsOpen);
    if (asked) {
      questions.push({ lineNo: i + 1, lines: [] });
      block = asked[1] ? null : questions[questions.length - 1];
      return;
    }
    const marker = line.match(render.reCoverage);
    if (marker) markers.push({ path: marker[1], value: marker[2] });
  });
  return { markers, blocks, unverified, questions, lines: blocks.flatMap((b) => b.lines) };
}

// The draft lines a refusal is about, quoted, so the fix needs no search of the draft: for a
// problem that opens with item addresses, the checklist lines covering those items and the
// `**Reguła:**` lines citing them; for one about a finding's `Linia` field, that field's line.
// Each problem gets ` [szkic L<n>: "<line>"; …]`; a problem it cannot place stays as it is.
function withDraftLines(problems, text) {
  const all = String(text).split(/\r?\n/);
  const scan = scanPart(text);
  const ticks = [...scan.lines, ...scan.unverified.flatMap((u) => u.lines)];
  const reAddress = /([a-z][a-z0-9-]*)#((?:\d+(?:-\d+)?)(?:,#?\d+(?:-\d+)?)*)/g;
  const itemsOf = (spec) => {
    const set = new Set();
    for (const m of String(spec).matchAll(reAddress)) {
      for (const n of render.expandItemSpec(m[2].replace(/#/g, '')) || []) set.add(`${m[1]}#${n}`);
    }
    return set;
  };
  const quote = (lineNo) => `L${lineNo}: "${all[lineNo - 1].trim().slice(0, 110)}${all[lineNo - 1].trim().length > 110 ? '…' : ''}"`;
  return problems.map((problem) => {
    const head = String(problem).split(': ')[0];
    const found = new Set();
    const wanted = /^[a-z][a-z0-9-]*#[\d,#-]+(?:[;,] ?[a-z][a-z0-9-]*#[\d,#-]+)*$/.test(head) ? itemsOf(head) : new Set();
    if (wanted.size) {
      for (const tick of ticks) {
        if ((tick.numbers || []).some((n) => wanted.has(`${tick.id}#${n}`))) found.add(tick.lineNo);
      }
      all.forEach((line, i) => {
        if (/^- \*\*Reguła:\*\*/.test(line.trim()) && [...itemsOf(line)].some((item) => wanted.has(item))) found.add(i + 1);
      });
    }
    const field = String(problem).match(/pol(?:a|e) Linia "([^"]*)"/);
    if (field) {
      all.forEach((line, i) => {
        if (line.trim() === `- **Linia:** ${field[1]}`) found.add(i + 1);
      });
    }
    if (!found.size) return problem;
    const shown = [...found].sort((a, b) => a - b).slice(0, 3);
    return `${problem} [szkic ${shown.map(quote).join('; ')}${found.size > shown.length ? `; … ${found.size - shown.length} więcej` : ''}]`;
  });
}

// The renderer's own parse, so every drift it would warn about at the end is named while the
// part can still be rewritten. A `sprawdzono N/M` warning is an honest `[ ]`, never a drift,
// and an `--only-md` run writes no PR fields at all. The marker's numbers are the assembly's to
// write (rewriteCoverage), and a missing, extra or doubled item is named below by its address,
// so the renderer's counts of them would only repeat it without saying which.
function parseWarnings(context, text) {
  const report = render.parseReport(`# Code Review: part | 2000-01-01 00:00\n${text}`);
  const warnings = report.warnings
    .filter((w) => !/: sprawdzono \d+\/\d+ pozycji checklist/.test(w))
    .filter((w) => !/: checklista ma \d+ z \d+ pozycji|: marker coverage mówi o \d+ sprawdzonych|: pozycja \S+ odchaczona dwa razy/.test(w))
    .filter((w) => context.outputFormat !== 'md' || !/znalezisko bez pola "PR (?:Problem|Expected|Locations)"/.test(w))
    .map((w) => w.replace(/\b([Ll]ini[ai])\s+(\d+)/g, (m, word, n) => `${word} ${Number(n) - 1}`));
  return { report, warnings };
}

function verdictOfLine(line) {
  const v = line.rest.match(reVerdict);
  return v ? { word: v[1], after: line.rest.slice(v.index + v[0].length).trim() } : null;
}

// A NIEZWERYFIKOWANE names what the reviewer could not have: a tool that was not run, a file
// outside the review (which exists, and which the review does not hold), data of the running
// application. Anything else was in front of them - and a requirement the project does not meet
// is a NARUSZENIE of the item that requires it, never a reason to skip the item.
function checkReason(at, reason, finder) {
  const prefix = unverifiedReasons.find((p) => reason.toLowerCase().startsWith(p));
  if (!prefix) {
    return [`${at}: powód NIEZWERYFIKOWANE zaczyna się od "${unverifiedReasons.join('", "')}" - od tego, czego zabrakło: narzędzia, którego nie uruchomiono, pliku spoza recenzji albo danych działającej aplikacji. Brak w projekcie czegoś, czego pozycja wymaga, to NARUSZENIE, nie powód.`];
  }
  const rest = reason.slice(prefix.length).trim();
  if (!rest) return [`${at}: "${prefix}" bez treści - powód mówi, czego dokładnie zabrakło.`];
  if (prefix !== unverifiedReasons[1] || !finder) return [];
  const token = leadingPath(rest);
  const found = token ? finder.outside(token) : null;
  if (!found) {
    return [`${at}: "${prefix} ${token || rest}" - nie ma takiej ścieżki (szukana od folderu pliku, od korzenia faktów i od korzenia projektu); ścieżka pliku spoza recenzji stoi zaraz po "${prefix}". Czego nie ma w repozytorium (kontrakt backendu, dane serwera), tego brakuje jako "${unverifiedReasons[2]} <czego zabrakło>".`];
  }
  if (found.reviewed) return [`${at}: "${prefix} ${found.path}" - ta ścieżka należy do recenzji (sama albo pliki w niej): przeczytaj ją i daj pozycji werdykt.`];
  return [];
}

// The lines of this file a NARUSZENIE names: the list that opens its parenthesis. What follows
// (a second question's answer, a probe's note) cites other files' lines and counts, and holds
// parentheses of its own (`user()`), so it is cut off before the numbers are read.
function violationLines(after) {
  return numbersIn(leadingList(after));
}

// The list that opens a verdict's parenthesis, before its first `;` or note prefix: an OK's lines
// are read there too. Its note cites the lines of a spec, a value (`2^31-1`) or the methods it
// left alone, and 6 of 16 refused parts of one run were such a note read as lines (2026-11-05).
function leadingList(after) {
  if (!after.startsWith('(')) return '';
  let depth = 0;
  let end = after.length;
  for (let i = 0; i < after.length; i++) {
    if (after[i] === '(') depth++;
    else if (after[i] === ')' && --depth === 0) {
      end = i;
      break;
    }
  }
  return after.slice(1, end).split(new RegExp(`;|${bundle.linePrefix.second}|${bundle.linePrefix.probe}|${bundle.linePrefix.strong}|${bundle.linePrefix.hint}`))[0];
}

// `ctx.handoff` - the addresses the item hands part of its subject to (rulebook `handoff`): named
// in an OK they are a remark beside its evidence, never the evidence; `ctx.perFile` - the line's
// instruction declares `findings: per-file`, whose items are facets of one requirement, so one
// file meeting it outside this one is the evidence of a whole range of them.
function checkTickLine(line, gates, count, finder = null, ctx = {}) {
  const at = `${line.id}#${line.spec}`;
  const verdict = verdictOfLine(line);
  if (!verdict) {
    return [`${at}: brak werdyktu - po adresie i etykiecie stoi "— OK (…)", "— NARUSZENIE (…)", "— BRAMKA: …" albo "— NIEZWERYFIKOWANE: …".`];
  }
  const fileNamedIn = finder ? finder.named : () => null;
  const problems = [];
  const { word, after } = verdict;
  if (word === 'NIEZWERYFIKOWANE') {
    if (line.ticked) problems.push(`${at}: NIEZWERYFIKOWANE przy [x] - niesprawdzona pozycja ma puste pole [ ].`);
    const reason = after.match(/^:\s*(\S.*)$/);
    if (!reason) problems.push(`${at}: NIEZWERYFIKOWANE bez powodu - zapis to "— NIEZWERYFIKOWANE: <czego zabrakło>".`);
    else problems.push(...checkReason(at, reason[1].trim(), finder));
  } else if (!line.ticked) {
    problems.push(`${at}: werdykt ${word} przy pustym polu [ ] - [ ] należy tylko do NIEZWERYFIKOWANE.`);
  }
  if (word !== 'NARUSZENIE' && render.reViolationVerdict.test(line.rest)) {
    problems.push(`${at}: słowo NARUSZENIE w linii z werdyktem ${word} - renderer pokaże tę pozycję jako złamaną.`);
  }
  if (word === 'OK') {
    const evidence = after.match(/^\((.*)\)/);
    const whole = evidence ? evidence[1].trim() : '';
    // A handed-off address is cut out before the evidence is read: its digits are no line.
    const handoff = ctx.handoff || new Set();
    const inner = handoff.size
      ? whole.replace(new RegExp(reAddress.source, 'gi'), (address) => (handoff.has(address.toLowerCase()) ? ' ' : address)).trim()
      : whole;
    // An address after the lines of this file is a remark, as long as nothing of this part
    // breaks the item it names: "(L12; wymaganie testu opisuje unit-tests#27)". An OK that
    // leans on a broken item, or has nothing but the address, is still deferred.
    const named = inner.match(reAddress);
    const lead = leadingList(after);
    const remark = named && ctx.violated && !ctx.violated.has(named[0].toLowerCase())
      && !reAddress.test(lead) && citedSpans(lead).length > 0;
    const deferred = remark ? null : named;
    const absent = isAbsence(inner);
    const numbered = /(^|[^\p{L}\p{N}])L?\d+/u.test(inner);
    const elsewhere = inner && !deferred ? fileNamedIn(inner) : null;
    const items = line.numbers ? line.numbers.length : 1;
    if (!whole) {
      problems.push(`${at}: OK bez dowodu - zapis to "— OK (L12, L18)" z liniami tego pliku, "— OK (tests/a.spec.ts)" ze ścieżką pliku, który spełnia wymaganie, albo "— OK (${noOccurrence})".`);
    } else if (deferred) {
      const allowed = ctx.handoffOf && ctx.handoffOf.length ? ` Ta pozycja przekazuje część przedmiotu tylko do: ${ctx.handoffOf.join(', ')}.` : '';
      problems.push(`${at}: OK odsyła do ${deferred[0]} - kod, który łamie pozycję, nigdy jej nie spełnia: dostaje własne "— NARUSZENIE (<linie>)", a nie OK z innym uzasadnieniem, a OK ma w nawiasie tylko linie tego pliku. Adres ${at} dochodzi do pola Reguła znaleziska ${deferred[0]} (najbardziej szczegółowy pierwszy), gdy to to samo wymaganie w innej instrukcji albo obie są pozycjami instrukcji z findings: per-file; inna pozycja tej samej instrukcji to inne wymaganie i własne znalezisko.${allowed}`);
    } else if (items > 1 && ctx.perFile && elsewhere && !numbered) {
      // One file meeting a per-file instruction answers each of its facets.
    } else if (items > 1 && (numbered || elsewhere || !absent)) {
      problems.push(`${at}: jedno OK na ${items} pozycji z dowodem "(${inner})" - linie i pliki są dowodem jednej pozycji. Każda pozycja, której przedmiot występuje w pliku, ma własną linię z liniami, z których odczytano jej werdykt; w jedną linię zwijają się tylko pozycje, których przedmiotu plik nie zawiera: "— OK (${noOccurrence})".`);
    } else if (!absent && !numbered && !elsewhere) {
      // A walker names the reviewed spec itself as the spec meeting the requirement (2 of 16).
      const self = ctx.selfPath || '';
      const itself = self && (inner.replace(/\\/g, '/').match(/[\w@+~.-]*(?:\/[\w@+~.-]+)*\.[A-Za-z][\w-]*/g) || [])
        .some((token) => token === self || self.endsWith(`/${token.replace(/^\.?\//, '')}`));
      problems.push(itself
        ? `${at}: dowód OK "(${whole})" to ścieżka tego samego pliku - dowodem są jego linie: "— OK (L12, L18)".`
        : `${at}: dowód OK "(${whole})" nie wskazuje linii tego pliku, istniejącego pliku ani "${noOccurrence}".`);
    } else if (!elsewhere && count) {
      // The lines are read from the opening list when it has any: what follows a `;` is a note.
      const spans = citedSpans(citedSpans(lead).length ? lead : inner);
      const beyond = [...new Set(spans.flat().filter((k) => k > count))];
      const covered = new Set();
      for (const [from, to] of spans) for (let k = Math.max(1, from); k <= Math.min(to, count); k++) covered.add(k);
      if (beyond.length) {
        problems.push(`${at}: dowód OK wskazuje linie ${beyond.join(', ')}, a plik ma ${count} linii - numery pochodzą z Read pliku contentPath; linie innego pliku (spec) stoją po jego ścieżce: "— OK (L12; tests/a.spec.ts:L40)".${ctx.beyondHint ? ctx.beyondHint(Math.max(...beyond)) : ''}`);
      } else if (!absent && count >= wholeFileMinLines && covered.size >= count * wholeFileShare) {
        problems.push(`${at}: dowód OK "(${inner})" obejmuje ${covered.size} z ${count} linii pliku - to cały plik, nie miejsce, z którego odczytano werdykt. Podaj linie, które rozstrzygają tę pozycję: deklarację, wywołanie, wiązanie, element, a przy regule kolejności pierwszą linię każdego elementu. Zakaz, którego przedmiotu plik nie zawiera, to "— OK (${noOccurrence})", a wymaganie spełnione w innym pliku (spec, trasa) wskazuje ten plik ścieżką.`);
      }
    }
  }
  if (word === 'NARUSZENIE') {
    const numbers = violationLines(after);
    if (numbers.length === 0) problems.push(`${at}: NARUSZENIE bez linii - zapis to "— NARUSZENIE (<linie z pola Linia znaleziska>)", linie stoją na początku nawiasu.`);
    const beyond = count ? numbers.filter((k) => k > count) : [];
    if (beyond.length) problems.push(`${at}: NARUSZENIE wskazuje linie ${beyond.join(', ')}, a plik ma ${count} linii.${ctx.beyondHint ? ctx.beyondHint(Math.max(...beyond)) : ''}`);
  }
  if (word === 'BRAMKA') {
    if (!Object.prototype.hasOwnProperty.call(gates, line.id)) {
      problems.push(`${at}: BRAMKA dla instrukcji bez bramki - bramką zamyka się tylko instrukcję z checklistGates (${Object.keys(gates).join(', ') || 'żadna'}).`);
    }
    if (!/^:\s*\S/.test(after)) problems.push(`${at}: BRAMKA bez powodu - zapis to "— BRAMKA: <czego plik nie zawiera>".`);
  }
  return problems;
}

// The lines of this file the item's bundle points at: every FAKT, WSKAZÓWKA and SONDA line.
function pointedLines(bound) {
  const lines = [
    ...[...(bound.strong || []), ...(bound.hints || [])].flatMap((fact) => fact.lines || []),
    ...(bound.probes || []).map((probe) => probe.line),
  ];
  return [...new Set(lines.filter(Number.isInteger))].sort((a, b) => a - b);
}

// A verdict against what the file's bundle showed the item (facts.json): a clean verdict answers
// every line the bundle points at, a FAKT gives way only to a reason, and an OK answers the
// item's second question. A NARUSZENIE or a failed gate needs nothing more from the bundle.
function checkBinding(at, word, after, bound) {
  const strong = bound.strong || [];
  const pointed = pointedLines(bound);
  const spans = citedSpans(after);
  const unanswered = pointed.filter((k) => !spans.some(([from, to]) => k >= from && k <= to));
  const named = (lines) => lines.map((k) => `L${k}`).join(', ');
  const kinds = [...new Set(strong.map((fact) => fact.kind))].join(', ');
  const problems = [];
  if (word === 'OK') {
    if (pointed.length && isAbsence(after)) {
      problems.push(`${at}: "${noOccurrence}", a paczka pliku wskazuje ${named(pointed)} - przedmiot pozycji jest w pliku, więc werdykt to NARUSZENIE albo OK z tymi liniami.`);
    } else if (unanswered.length) {
      problems.push(`${at}: OK nie odpowiada na ${named(unanswered)} z paczki pliku (FAKT, WSKAZÓWKA, SONDA) - dowód wymienia każdą z tych linii i mówi, czemu jej kod nie łamie pozycji; linia, która łamie, to NARUSZENIE.`);
    }
    if (strong.length && !after.toLowerCase().includes(factNotApplicable)) {
      problems.push(`${at}: FAKT [${kinds}] przeczy OK - pozycja dostaje NARUSZENIE, a OK tylko z "${factNotApplicable} <czemu fakt nie łamie tej pozycji>" w dowodzie.`);
    }
    if (bound.secondQuestion && !after.toLowerCase().includes(secondAnswer)) {
      problems.push(`${at}: OK bez odpowiedzi na drugie pytanie z paczki ("${bound.secondQuestion}") - dowód zawiera "${secondAnswer} <odpowiedź>".`);
    }
  } else if (word === 'NIEZWERYFIKOWANE') {
    if (strong.length) {
      problems.push(`${at}: NIEZWERYFIKOWANE przy FAKT [${kinds}] - fakt rozstrzyga pozycję: NARUSZENIE albo OK (${named(pointed)}; ${factNotApplicable} <powód>).`);
    } else if (unanswered.length) {
      problems.push(`${at}: NIEZWERYFIKOWANE pomija ${named(unanswered)} z paczki pliku - powód mówi, czego o tych liniach nie da się ustalić.`);
    }
  }
  return problems;
}

// An item with `decides` hits of a static check (review-bundle.cjs bindFile `static`): the tool
// settled it on those lines, so a reason cannot overrule it - a wrong hit is fixed in the map.
function checkStatic(at, word, after, hits) {
  const named = hits.map((hit) => `L${hit.line} (${hit.rule})`).join(', ');
  if (word !== 'NARUSZENIE') {
    return [`${at}: ${bundle.staticPrefix} ${named} - narzędzie rozstrzygnęło tę pozycję: werdykt to NARUSZENIE (${hits.map((hit) => `L${hit.line}`).join(', ')}) ze znaleziskiem; ${word} jest odrzucane, a "${factNotApplicable}" tu nie działa (błędne trafienie poprawia się w static-map.json).`];
  }
  const cited = violationLines(after);
  const missed = hits.filter((hit) => !cited.some((k) => k >= hit.line && k <= Math.max(hit.line, hit.endLine || hit.line)));
  return missed.length ? [`${at}: NARUSZENIE nie wskazuje ${missed.map((hit) => `L${hit.line} (${hit.rule})`).join(', ')} z linii ${bundle.staticPrefix} paczki - linie trafień stoją w nawiasie i w polu Linia znaleziska.`] : [];
}

// facts.json of the target (review-bundle.cjs factsDocument). Missing or unreadable, a part is
// checked without it: the facts sharpen the check, they never gate a Write.
function readFacts(target) {
  if (!target || !target.factsPath) return null;
  try {
    const facts = JSON.parse(fs.readFileSync(target.factsPath, 'utf8'));
    return facts && facts.version === bundle.factsVersion && facts.files ? facts : null;
  } catch {
    return null;
  }
}

function lineBounds(report, files, lineCount, target = null) {
  const problems = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const section of report.files) {
    const file = byPath.get(section.path);
    const count = file ? lineCount(file) : null;
    if (!count) continue;
    for (const finding of section.findings) {
      const beyond = numbersIn(finding.lines).filter((k) => k > count);
      if (beyond.length) {
        const hint = target ? beyondHint(target, files.indexOf(file) + 1, Math.max(...beyond), lineCount) : '';
        problems.push(`${section.path}: pole Linia "${finding.lines}" wskazuje ${beyond.join(', ')}, a plik ma ${count} linii - numery pochodzą z Read pliku contentPath.${hint}`);
      }
    }
  }
  return problems;
}

// A checklist never states one requirement twice, so two of its items in one finding are two
// defects sharing a block - one severity, one expected result, one PR comment, one key hit.
// An instruction declaring `findings: per-file` turns that around: its items are facets of one
// requirement (a missing spec leaves every branch untested at once), so all the file breaks
// under it is one finding naming each broken item, and a second finding splits one defect.
function bundledFindings(report, perFile = new Set()) {
  const problems = [];
  for (const section of report.files) {
    const perFileLines = new Map();
    for (const finding of section.findings) {
      const byId = new Map();
      for (const tag of finding.tags || []) {
        if (!tag.address) continue;
        if (!byId.has(tag.address.id)) byId.set(tag.address.id, new Set());
        byId.get(tag.address.id).add(`${tag.address.id}#${tag.address.n}`);
      }
      for (const id of byId.keys()) {
        if (perFile.has(id)) perFileLines.set(id, [...(perFileLines.get(id) || []), finding.lines]);
      }
      const shared = [...byId].filter(([id, addresses]) => !perFile.has(id) && addresses.size > 1).flatMap(([, addresses]) => [...addresses]);
      if (shared.length) {
        problems.push(`${section.path}: znalezisko z pola Linia "${finding.lines}" łączy ${compact(shared)} - pozycje jednej instrukcji to różne wymagania, więc każda dostaje własne znalezisko z własnym Problem, Oczekiwane i liniami. Kilka adresów w polu Reguła należy tylko do tego samego wymagania zapisanego w różnych instrukcjach.`);
      }
    }
    for (const [id, lines] of perFileLines) {
      if (lines.length > 1) {
        problems.push(`${section.path}: ${lines.length} znaleziska instrukcji ${id} (pola Linia ${lines.map((l) => `"${l}"`).join(', ')}) - ${id} deklaruje findings: per-file, więc wszystko, co plik łamie w jej pozycjach, to jedno znalezisko: jego Problem wymienia każdy przypadek, a pole Reguła każdą złamaną pozycję.`);
      }
    }
  }
  return problems;
}

function checkFilePart(context, target, number, digits, scan, report, options) {
  const problems = [];
  const file = target.files[number - 1];
  if (options.sequential) {
    const missing = [];
    // A part of the same batch may still be on its way in this response, or waiting as a draft;
    // a part of another window is another walker's.
    for (let k = windowOf(target, number)[0]; k < number; k++) if (!sameBatch(target, k, number) && options.readPart(k) === null) missing.push(k);
    if (missing.length) {
      problems.push(`${missingRefusal}: ${listParts(missing, target, digits)} - pliki okna idą po kolei, a część każdego pliku (albo partii z paczki) jest zapisana, zanim otworzysz następny.`);
    }
  }
  if (scan.markers.length === 0) {
    problems.push(`brak markera coverage - część kończy linia "<!-- coverage: ${file.path} <sprawdzone>/${file.checklistTotal} -->" (liczby przelicza złożenie raportu).`);
  } else if (scan.markers.length > 1) {
    problems.push(`${scan.markers.length} markery coverage - część jednego pliku ma dokładnie jeden.`);
  }
  if (scan.blocks.length > 1) problems.push(`${scan.blocks.length} bloki checklisty - część jednego pliku ma najwyżej jeden.`);
  if (scan.unverified.length) {
    problems.push(`blok "<!-- unverified:" należy do części przejścia międzyplikowego (part${pad(target.files.length + 1, digits)}), nie do części pliku.`);
  }
  if (scan.questions.length) {
    problems.push(`blok "${bundle.questionsOpen}" należy do części przejścia międzyplikowego (part${pad(target.files.length + 1, digits)}), nie do części pliku.`);
  }
  const name = `part${pad(number, digits)}`;
  for (const marker of scan.markers) {
    if (marker.path !== file.path) problems.push(`marker coverage nazywa "${marker.path}", a ${name} należy do pliku nr ${number} z target.files: "${file.path}".`);
  }
  for (const block of scan.blocks) {
    if (block.path !== file.path) problems.push(`blok checklisty nazywa "${block.path}", a ${name} należy do "${file.path}".`);
  }
  const marker = scan.markers[0];
  if (marker && marker.value === 'mechanical') {
    if (target.kind === 'folder') problems.push('marker "mechanical" w trybie folder - tam każdy plik jest dodany w całości i przechodzi pełną checklistę.');
    return problems;
  }
  const gates = context.checklistGates || {};
  const count = options.lineCount(file);
  const facts = options.facts;
  const finder = pathFinder(context, file, options.root, facts && facts.factRoot, options.snapshot);
  const bound = (facts && facts.files[file.path] && facts.files[file.path].items) || {};
  const { prepared, sameAs, handoff } = rulesOf(facts);
  const perFileIds = new Set(context.checklistPerFile || []);
  const ownFindings = report.files.filter((section) => section.path === file.path).flatMap((section) => section.findings);
  const verdictOf = new Map();
  const wordsById = new Map();
  const firstLine = new Map();
  const doubled = new Map();
  // The items this part reports as broken: by a NARUSZENIE line, or in a finding's Reguła.
  const violated = new Set();
  for (const line of scan.lines) {
    const verdict = verdictOfLine(line);
    if (verdict && verdict.word === 'NARUSZENIE') for (const k of line.numbers || []) violated.add(`${line.id}#${k}`.toLowerCase());
  }
  for (const finding of ownFindings) {
    for (const tag of finding.tags || []) if (tag.address) violated.add(`${tag.address.id}#${tag.address.n}`.toLowerCase());
  }
  for (const line of scan.lines) {
    const handoffOf = [...new Set((line.numbers || []).flatMap((k) => handoff[`${line.id}#${k}`] || []))];
    problems.push(...checkTickLine(line, gates, count, finder, {
      violated,
      handoff: new Set(handoffOf.map((address) => address.toLowerCase())), handoffOf, perFile: perFileIds.has(line.id),
      beyondHint: (highest) => beyondHint(target, number, highest, options.lineCount),
      selfPath: file.path,
    }));
    for (const k of line.numbers || []) {
      const address = `${line.id}#${k}`;
      if (!firstLine.has(address)) {
        firstLine.set(address, line.lineNo);
        continue;
      }
      const pair = `${firstLine.get(address)} i ${line.lineNo}`;
      doubled.set(pair, [...(doubled.get(pair) || []), address]);
    }
    const verdict = verdictOfLine(line);
    if (!verdict || !line.numbers) continue;
    for (const k of line.numbers) verdictOf.set(`${line.id}#${k}`, verdict.word);
    // No review can check what the rulebook answered in advance: an OK there is a guess.
    const ready = line.numbers.map((k) => `${line.id}#${k}`).filter((address) => prepared[address]);
    if (verdict.word === 'OK' && ready.length) {
      problems.push(`${compact(ready)}: OK przy pozycji z gotowym werdyktem w paczce - przepisz go bez zmian: "[ ] ${ready[0]} — NIEZWERYFIKOWANE: ${prepared[ready[0]]}".`);
    }
    // One defect breaks both sides of a `sameAs` pair: an OK on lines a partner's finding breaks
    // is the partner's defect left out of this item.
    if (verdict.word === 'OK' && line.numbers.length === 1) {
      const address = `${line.id}#${line.numbers[0]}`;
      const partners = sameAs[address] || [];
      const inner = (verdict.after.match(/^\((.*)\)/) || [])[1] || '';
      const okLines = new Set(citedSpans(inner).flatMap(([from, to]) => Array.from({ length: Math.min(to - from, 5000) + 1 }, (_, i) => from + i)));
      const hit = partners.length && okLines.size && ownFindings.find((finding) => {
        const addresses = addressesOf(finding);
        return !addresses.includes(address) && addresses.some((a) => partners.includes(a)) && [...lineSet(finding.lines)].some((k) => okLines.has(k));
      });
      if (hit) {
        const partner = addressesOf(hit).find((a) => partners.includes(a));
        problems.push(`${address}: OK na liniach znaleziska ${partner} (Linia ${hit.lines}) - paczka oznacza te pozycje "ta sama wada", więc ta sama wada łamie obie: dopisz ${address} do pola Reguła tego znaleziska i daj mu NARUSZENIE (${hit.lines}).`);
      }
    }
    if (!wordsById.has(line.id)) wordsById.set(line.id, new Set());
    wordsById.get(line.id).add(verdict.word);
    // A STATYCZNA line is a tool's verdict: NARUSZENIE citing its lines, nothing else.
    for (const a of line.numbers.map((k) => `${line.id}#${k}`)) {
      if (bound[a] && (bound[a].static || []).length) problems.push(...checkStatic(a, verdict.word, verdict.after, bound[a].static));
    }
    // What the bundle showed an item is answered on the item's own line.
    if (verdict.word !== 'OK' && verdict.word !== 'NIEZWERYFIKOWANE') continue;
    const answering = line.numbers.map((k) => `${line.id}#${k}`)
      .filter((a) => bound[a] && (verdict.word === 'OK' || pointedLines(bound[a]).length));
    if (answering.length && line.numbers.length > 1) {
      problems.push(`${line.id}#${line.spec}: ${compact(answering)} ma w paczce pliku FAKT, WSKAZÓWKĘ, SONDĘ albo drugie pytanie - taka pozycja dostaje własną linię z werdyktem, który na nie odpowiada.`);
    } else if (answering.length) {
      problems.push(...checkBinding(`${line.id}#${line.spec}`, verdict.word, verdict.after, bound[answering[0]]));
    }
  }
  for (const [pair, addresses] of doubled) {
    problems.push(`${compact(addresses)}: w dwóch liniach bloku (linie ${pair} części) - każda pozycja planu stoi w bloku dokładnie raz; usuń ją z jednej z tych linii.`);
  }
  // A failed gate answers every item of the instruction at once; a gate that held answers none.
  for (const [id, words] of wordsById) {
    if (words.has('BRAMKA') && words.size > 1) {
      problems.push(`${id}: BRAMKA obok innych werdyktów - bramka, która nie przeszła, zamyka wszystkie pozycje instrukcji z planu pliku; bramka, która przeszła, nie zamyka żadnej.`);
    }
  }
  const plan = planItems(context, file);
  if (plan && scan.blocks.length) {
    const walked = new Set(scan.lines.flatMap((line) => (line.numbers || []).map((k) => `${line.id}#${k}`)));
    const missing = [...plan].filter((a) => !walked.has(a));
    const extra = [...walked].filter((a) => !plan.has(a));
    if (missing.length) problems.push(`brak pozycji planu: ${compact(missing)} - blok obejmuje każdą pozycję z checklistPlans[${file.plan}] dokładnie raz.`);
    if (extra.length) problems.push(`pozycje spoza planu: ${compact(extra)} - pozycja, której plan pliku nie wymienia, nie dostaje linii.`);
  }

  // Ticks and findings are one record: a broken item points at its finding, and a finding
  // at the items it breaks.
  const cited = new Map();
  for (const section of report.files) {
    for (const finding of section.findings) {
      for (const tag of finding.tags || []) {
        if (!tag.address) continue;
        const address = `${tag.address.id}#${tag.address.n}`;
        if (!cited.has(address)) cited.set(address, new Set());
        cited.get(address).add(section.path);
      }
    }
  }
  for (const [address, word] of verdictOf) {
    if (word === 'NARUSZENIE' && !cited.has(address)) {
      problems.push(`${address}: NARUSZENIE bez znaleziska - żadne znalezisko tej części nie ma "${address}" w polu Reguła.`);
    }
  }
  for (const [address, paths] of cited) {
    const word = verdictOf.get(address);
    if (paths.has(file.path) && word && word !== 'NARUSZENIE') {
      problems.push(`${address}: znalezisko cytuje tę pozycję, a checklista daje jej ${word} - złamana pozycja ma werdykt NARUSZENIE.`);
    }
  }
  return problems;
}

// An item left [ ] in `unverifiedMinFiles` files or more is answered once more, in the
// cross-file part, for the whole target: what one file could not settle, all of them together
// often can (a view's consistency, one name across several files). Its block lists exactly
// those items, each with a verdict of its own.
// The items the cross-file block answers: [ ] in `unverifiedMinFiles` file parts or more, except
// the prepared ones - the rulebook already said no review can settle them. Each with its files.
function openAcross(target, readPart, prepared = {}) {
  const partsOf = new Map();
  (target.files || []).forEach((file, i) => {
    const text = readPart(i + 1);
    if (text === null) return;
    for (const line of scanPart(text).lines) {
      if (line.ticked || !line.numbers) continue;
      for (const k of line.numbers) {
        const address = `${line.id}#${k}`;
        if (!prepared[address]) partsOf.set(address, new Set([...(partsOf.get(address) || []), i + 1]));
      }
    }
  });
  return [...partsOf].filter(([, parts]) => parts.size >= unverifiedMinFiles)
    .map(([address, parts]) => ({ address, files: [...parts].map((k) => target.files[k - 1].path) }));
}

// What the cross bundle shows before the pass (review-hooks.cjs): every finding the file parts
// report, as `<addresses> (<lines>)`, and the items the block has to answer.
function reportedState(target, readPart, facts) {
  const reported = [];
  (target.files || []).forEach((file, i) => {
    const text = readPart(i + 1);
    if (text === null) return;
    for (const section of partReport(text).files) {
      const entries = section.findings.map((finding) => `${compact(addressesOf(finding)) || 'bez adresu'} (${finding.lines || '?'})`);
      if (entries.length) reported.push({ path: section.path, entries });
    }
  });
  const open = openAcross(target, readPart, rulesOf(facts).prepared).map(({ address, files }) => ({
    address,
    files: files.slice(0, 5).join(', ') + (files.length > 5 ? `, … (${files.length} razem)` : ''),
  }));
  return { reported, open };
}

// One defect, one finding: a cross-file finding whose lines a finding of that file's own part
// already covers, under the same address or its `sameAs` partner, reports it a second time.
function repeatedFindings(target, digits, report, readPart, rules) {
  const problems = [];
  for (const section of report.files) {
    const index = (target.files || []).findIndex((f) => f.path === section.path);
    const text = index === -1 ? null : readPart(index + 1);
    if (text === null) continue;
    const own = (partReport(text).files.find((s) => s.path === section.path) || { findings: [] }).findings;
    for (const finding of section.findings) {
      const lines = lineSet(finding.lines);
      const addresses = addressesOf(finding);
      if (lines.size === 0 || addresses.length === 0) continue;
      const wanted = new Set(addresses.flatMap((a) => [a, ...(rules.sameAs[a] || [])]));
      const twin = own.find((f) => {
        const covered = lineSet(f.lines);
        return addressesOf(f).some((a) => wanted.has(a)) && [...lines].every((k) => covered.has(k));
      });
      if (twin) {
        problems.push(`${section.path}: znalezisko z pola Linia "${finding.lines}" (${compact(addresses)}) powtarza znalezisko part${pad(index + 1, digits)} (Linia "${twin.lines}", ${compact(addressesOf(twin))}) - wada, którą zgłasza część pliku, nie wraca w przejściu międzyplikowym. Usuń je stąd; drugą stronę duplikacji dopisz najwyżej w polu Problem tamtego znaleziska nie tutaj.`);
      }
    }
  }
  return problems;
}

// The cross-file part answers each of its six questions and each jscpd candidate on a line of
// its own, in the `<!-- questions:` block (references/cross-file.md). Until 0.26 an empty part
// passed: a pass that opened no candidate and never asked questions 3-5 looked exactly like one
// that found nothing (measured on a 115-file run, 2026-10-27: four High duplications missed).
function checkQuestions(target, digits, scan, report, options) {
  const problems = [];
  const { question, candidate } = bundle.questionIds;
  const candidates = (target.duplicationCandidates || []).length;
  const required = [
    ...Array.from({ length: bundle.crossQuestions }, (_, i) => `${question}#${i + 1}`),
    ...Array.from({ length: candidates }, (_, i) => `${candidate}#${i + 1}`),
  ];
  const asked = `pytania 1-${bundle.crossQuestions}${candidates ? ` i każdy z ${candidates} kandydatów jscpd (${candidate}#1-#${candidates})` : ''}`;
  if (scan.questions.length === 0) {
    problems.push(`brak bloku "${bundle.questionsOpen}" - część przejścia odpowiada w nim na ${asked}, każde w osobnej linii z werdyktem (wzór w "## Zapis części" paczki przejścia).`);
    return problems;
  }
  if (scan.questions.length > 1) problems.push(`${scan.questions.length} bloki "${bundle.questionsOpen}" - część przejścia ma dokładnie jeden.`);
  const listed = new Map();
  const doubled = [];
  for (const line of scan.questions[0].lines) {
    for (const k of line.numbers || []) {
      const address = `${line.id}#${k}`;
      if (listed.has(address)) doubled.push(address);
      listed.set(address, line);
    }
  }
  const missing = required.filter((address) => !listed.has(address));
  const extra = [...listed.keys()].filter((address) => !required.includes(address));
  if (doubled.length) problems.push(`${compact(doubled)}: w dwóch liniach bloku questions - każde pytanie i każdy kandydat stoi w nim dokładnie raz.`);
  if (missing.length) problems.push(`brak w bloku questions: ${compact(missing)} - blok odpowiada na ${asked}.`);
  if (extra.length) problems.push(`w bloku questions adresy spoza ${asked}: ${compact(extra)}.`);
  const ownFindings = report.files.reduce((count, section) => count + section.findings.length, 0);
  for (const [address, line] of listed) {
    if (!required.includes(address)) continue;
    const verdict = verdictOfLine(line);
    if (!verdict || verdict.word === 'BRAMKA') {
      problems.push(`${address}: werdykt w bloku questions to OK, NARUSZENIE albo NIEZWERYFIKOWANE.`);
      continue;
    }
    if (verdict.word === 'OK' && !/^(?:\(\s*[^)\s][^)]*\)|:\s*\S)/.test(verdict.after)) {
      problems.push(`${address}: OK bez tego, co sprawdzono - "OK (<co otwarłeś i przejrzałeś>)"${address.startsWith(candidate) ? ', u kandydata "OK (<kształt narzucony | dane równoległe | sama składnia>: <dlaczego>)"' : ''}.`);
    }
    if (verdict.word === 'NARUSZENIE') {
      const cited = [...verdict.after.matchAll(/\bpart(\d+)\b/gi)].map((m) => Number(m[1]));
      if (ownFindings === 0 && !cited.some((k) => hasFinding(options.readPart(k)))) {
        problems.push(`${address}: NARUSZENIE bez znaleziska - ta część nie ma żadnego, a linia nie wskazuje (partNN) części pliku, która je zgłasza.`);
      }
    }
    if (verdict.word === 'NIEZWERYFIKOWANE') problems.push(...checkReason(address, verdict.after.replace(/^:\s*/, ''), null));
  }
  return problems;
}

function checkCrossPart(context, target, digits, scan, report, options) {
  const problems = [];
  const rules = rulesOf(options.facts);
  problems.push(...repeatedFindings(target, digits, report, options.readPart, rules));
  problems.push(...checkQuestions(target, digits, scan, report, options));
  const required = openAcross(target, options.readPart, rules.prepared).map(({ address }) => address);
  if (scan.unverified.length > 1) problems.push(`${scan.unverified.length} bloki "<!-- unverified:" - część przejścia ma najwyżej jeden.`);
  const block = scan.unverified[0];
  if (!block) {
    if (required.length) {
      problems.push(`brak bloku "<!-- unverified:" - ${compact(required)}: [ ] w co najmniej ${unverifiedMinFiles} plikach. Przejście międzyplikowe daje każdej z tych pozycji jeden werdykt dla całego celu, w tym bloku.`);
    }
    return problems;
  }
  const listed = new Map();
  const doubled = [];
  for (const line of block.lines) {
    for (const k of line.numbers || []) {
      const address = `${line.id}#${k}`;
      if (listed.has(address)) doubled.push(address);
      listed.set(address, line);
    }
  }
  if (doubled.length) problems.push(`${compact(doubled)}: w dwóch liniach bloku unverified - każda pozycja stoi w nim dokładnie raz.`);
  const missing = required.filter((address) => !listed.has(address));
  // A prepared item listed anyway is tolerated: its verdict is the rulebook's either way.
  const extra = [...listed.keys()].filter((address) => !required.includes(address) && !rules.prepared[address]);
  if (missing.length) problems.push(`brak w bloku unverified: ${compact(missing)} - każda pozycja [ ] w co najmniej ${unverifiedMinFiles} plikach dostaje tu werdykt.`);
  if (extra.length) problems.push(`w bloku unverified pozycje, które nie są [ ] w co najmniej ${unverifiedMinFiles} plikach: ${compact(extra)} - blok obejmuje dokładnie te, które są.`);
  const cited = new Set();
  for (const section of report.files) {
    for (const finding of section.findings) {
      for (const tag of finding.tags || []) if (tag.address) cited.add(`${tag.address.id}#${tag.address.n}`);
    }
  }
  const finder = pathFinder(context, null, options.root, options.facts && options.facts.factRoot, options.snapshot);
  for (const line of block.lines) {
    const verdict = verdictOfLine(line);
    if (verdict && verdict.word === 'BRAMKA') {
      problems.push(`${line.id}#${line.spec}: BRAMKA w bloku unverified - bramka zamyka instrukcję w części pliku; tu werdykt to OK, NARUSZENIE albo NIEZWERYFIKOWANE.`);
      continue;
    }
    problems.push(...checkTickLine(line, {}, null, finder));
    if (!verdict || verdict.word !== 'NARUSZENIE') continue;
    for (const k of line.numbers || []) {
      const address = `${line.id}#${k}`;
      if (!cited.has(address)) problems.push(`${address}: NARUSZENIE w bloku unverified bez znaleziska - znalezisko tej części ma "${address}" w polu Reguła.`);
    }
  }
  return problems;
}

// `options.readPart(k)` returns the text of part k (null when it does not exist);
// `options.sequential` also demands every earlier file's part - the hook's view, where
// the parts are being written one by one - and, unless `options.timing` is false, a gap of
// `partGapMs` after the part before, read from `options.writtenAt(k)` against `options.now`.
function checkPart(context, target, partPath, text, options = {}) {
  const m = path.basename(partPath).match(rePartName);
  if (!m) return [];
  const files = target.files || [];
  const n = files.length;
  const number = Number(m[2]);
  const digits = m[2].length;
  const stem = path.join(path.dirname(partPath), m[1]);
  const partFile = (k) => `${stem}.part${pad(k, digits)}.md`;
  const opts = {
    sequential: !!options.sequential,
    timing: options.timing !== false,
    readPart: options.readPart || ((k) => {
      try {
        return fs.readFileSync(partFile(k), 'utf8');
      } catch {
        return null;
      }
    }),
    writtenAt: options.writtenAt || ((k) => {
      try {
        return fs.statSync(partFile(k)).mtimeMs;
      } catch {
        return null;
      }
    }),
    now: options.now === undefined ? Date.now() : options.now,
    lineCount: options.lineCount || memoLineCount(),
    facts: options.facts === undefined ? readFacts(target) : options.facts,
    // Where a path in OK evidence is looked up: the project the context was built for.
    root: context.project || options.root || process.cwd(),
    // ... after the reviewed revision itself, where the target has one of its own.
    snapshot: target.snapshotDir && fs.existsSync(target.snapshotDir) ? target.snapshotDir : null,
  };
  const problems = [];
  const width = Math.max(2, String(n + 2).length);
  if (digits !== width) {
    problems.push(`numer części ma ${digits} cyfr(y), a ten cel numeruje części na ${width} (liczba plików + 2 = ${n + 2}) - glob złożenia ułożyłby je w złej kolejności.`);
  }
  const body = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (n === 0) {
    if (number !== 1) problems.push(`cel bez plików ma jedną część, part${pad(1, width)} - nie ma części nr ${number}.`);
    else if (body.join('\n') !== render.emptyBodies[1]) problems.push(`cel bez plików ma w jedynej części wyłącznie linię "${render.emptyBodies[1]}".`);
    return problems;
  }
  if (number < 1 || number > n + 2) {
    problems.push(`numer części ${number} poza zakresem - pliki mają części 1-${n}, przejście międzyplikowe ${n + 1}, linia zamykająca celu bez znalezisk ${n + 2}.`);
    return problems;
  }

  // One part per response: the Write of part N-1 rides with the Reads of file N's bundle and
  // content, and part N comes in a response of its own, after that file's walk. The parts of
  // one batch come together, in the order of its bundles.
  // Another window's part is another walker's response, written whenever that walker is ready;
  // the cross-file part follows the last file of any window.
  const sameWalker = number > n || windowOf(target, number - 1)[0] === windowOf(target, number)[0];
  if (opts.sequential && opts.timing && number >= 2 && number <= n + 1 && sameWalker && !sameBatch(target, number - 1, number)) {
    const written = opts.writtenAt(number - 1);
    if (written !== null && opts.now - written < partGapMs) {
      // A caller collecting notes lets the part land with one: the walk behind it is done, and a
      // refusal only brought the same text back a response later.
      const said = `part${pad(number - 1, digits)} zapisano ${Math.max(0, (opts.now - written) / 1000).toFixed(1)} s temu - ${timingRefusal} (razem tylko części jednej partii z paczki): następny plik przechodzisz i zapisujesz w osobnej odpowiedzi.`;
      if (Array.isArray(options.notes)) options.notes.push(said);
      else problems.push(said);
    }
  }
  const { report, warnings } = parseWarnings(context, text);
  problems.push(...warnings);
  problems.push(...lineBounds(report, files, opts.lineCount, target));
  problems.push(...bundledFindings(report, new Set(context.checklistPerFile || [])));
  const scan = scanPart(text);
  if (number <= n + 1) {
    const stray = body.find((line) => render.emptyBodies.includes(line));
    if (stray) problems.push(`linia "${stray}" należy tylko do ostatniej części celu - tu parser urwałby na niej czytanie raportu.`);
  }
  if (number <= n) {
    problems.push(...checkFilePart(context, target, number, digits, scan, report, opts));
  } else if (number === n + 1) {
    if (scan.markers.length || scan.blocks.length) {
      problems.push('część przejścia międzyplikowego nie ma bloku checklisty ani markera coverage - te należą do części plików.');
    }
    if (opts.sequential) {
      const missing = [];
      for (let k = 1; k <= n; k++) if (opts.readPart(k) === null) missing.push(k);
      if (missing.length) problems.push(`przejście międzyplikowe przed częściami wszystkich plików - brakuje: ${listParts(missing, target, digits)}.`);
    }
    problems.push(...checkCrossPart(context, target, digits, scan, report, opts));
  } else {
    if (body.join('\n') !== render.emptyBodies[0]) problems.push(`ostatnia część celu bez znalezisk to wyłącznie linia "${render.emptyBodies[0]}".`);
    const withFindings = [];
    for (let k = 1; k <= n + 1; k++) if (hasFinding(opts.readPart(k))) withFindings.push(`part${pad(k, digits)}`);
    if (withFindings.length) {
      problems.push(`"${render.emptyBodies[0]}" przy znaleziskach w ${withFindings.slice(0, 5).join(', ')}${withFindings.length > 5 ? ', …' : ''} - ta linia zamyka tylko cel, w którym nic nie znaleziono. Nie zapisuj tej części ani żadnej innej w jej miejsce: cel jest kompletny.`);
    }
  }
  return problems;
}

function checkAssembly(context, target) {
  const files = target.files || [];
  const n = files.length;
  const dir = path.dirname(target.reportPath);
  const stemName = path.basename(target.reportPath).replace(/\.md$/i, '');
  const problems = [];
  let header = '';
  try {
    header = fs.readFileSync(target.reportPath, 'utf8').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  } catch {}
  if (!render.reHeader.test(header)) problems.push(`${target.reportPath}: brak nagłówka raportu (Step 4) - zapisz go przed złożeniem.`);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [...problems, `nie można odczytać folderu raportu ${dir} (${(err && err.message) || err}).`];
  }
  const byNumber = new Map();
  const widths = new Set();
  for (const name of names) {
    const m = name.match(rePartName);
    if (!m || m[1] !== stemName) continue;
    const number = Number(m[2]);
    widths.add(m[2].length);
    if (byNumber.has(number)) {
      problems.push(`dwie części o numerze ${number}: ${byNumber.get(number).name} i ${name}.`);
      continue;
    }
    byNumber.set(number, { name, file: path.join(dir, name) });
  }
  if (byNumber.size === 0) return [...problems, `brak części raportu obok ${target.reportPath}.`];
  if (widths.size > 1) problems.push(`części mają numery różnej szerokości (${[...widths].join(', ')} cyfr) - glob złożenia ułoży je w złej kolejności.`);
  const textOf = (k) => {
    const part = byNumber.get(k);
    if (!part) return null;
    if (part.text === undefined) {
      try {
        part.text = fs.readFileSync(part.file, 'utf8');
      } catch {
        part.text = null;
      }
    }
    return part.text;
  };
  const lineCount = memoLineCount();
  const facts = readFacts(target);
  for (const number of [...byNumber.keys()].sort((a, b) => a - b)) {
    const part = byNumber.get(number);
    const text = textOf(number);
    if (text === null) {
      problems.push(`${part.name}: nie można odczytać.`);
      continue;
    }
    for (const problem of checkPart(context, target, part.file, text, { readPart: textOf, lineCount, facts })) {
      problems.push(`${part.name}: ${problem}`);
    }
  }
  const sections = [...byNumber.keys()].map(textOf).filter((text) => text !== null).flatMap((text) => partReport(text).files);
  problems.push(...noSpecConflicts(sections, rulesOf(facts)));
  const width = Math.max(2, String(n + 2).length);
  if (n === 0) {
    if (!byNumber.has(1)) problems.push(`brak części part${pad(1, width)} z linią "${render.emptyBodies[1]}".`);
    return problems;
  }
  const missing = [];
  for (let k = 1; k <= n; k++) if (!byNumber.has(k)) missing.push(k);
  if (missing.length) problems.push(`brak części plików: ${listParts(missing, target, width)} - każdy plik z target.files ma własną część.`);
  if (!byNumber.has(n + 1)) {
    problems.push(`brak części przejścia międzyplikowego (part${pad(n + 1, width)}) - przejście jest obowiązkowe, a gdy nic nie znalazło, jego część jest pusta.`);
  }
  let anyFinding = false;
  for (let k = 1; k <= n + 1; k++) if (hasFinding(textOf(k))) anyFinding = true;
  if (!anyFinding && !byNumber.has(n + 2)) {
    problems.push(`cel bez znalezisk kończy część part${pad(n + 2, width)} z jedną linią "${render.emptyBodies[0]}".`);
  }
  return problems;
}

// The coverage numbers are counted, not trusted: once every part passed, each file's marker is
// rewritten with the ticked items of its block and the plan's total, so a miscount never
// reaches the report and never stops it. Returns how many parts changed.
function rewriteCoverage(target) {
  const files = target.files || [];
  const width = Math.max(2, String(files.length + 2).length);
  const stem = String(target.reportPath).replace(/\.md$/i, '');
  let changed = 0;
  files.forEach((file, i) => {
    const partPath = `${stem}.part${pad(i + 1, width)}.md`;
    let text;
    try {
      text = fs.readFileSync(partPath, 'utf8');
    } catch {
      return;
    }
    const scan = scanPart(text);
    if (scan.markers.length !== 1 || scan.markers[0].value === 'mechanical') return;
    const ticked = new Set();
    for (const line of scan.lines) if (line.ticked) for (const k of line.numbers || []) ticked.add(`${line.id}#${k}`);
    const marker = `<!-- coverage: ${file.path} ${ticked.size}/${file.checklistTotal} -->`;
    const next = text.split(/(\r?\n)/).map((chunk) => (render.reCoverage.test(chunk.trim()) ? marker : chunk)).join('');
    if (next === text) return;
    fs.writeFileSync(partPath, next);
    changed++;
  });
  return changed;
}

// The fixed severities (facts.json `rules.severity`, by item address or instruction id) settle
// each finding's severity line once every part passed: the highest one its addresses carry -
// and the reviewer's own, when an address carries none and the reviewer's is higher. A 🔵 stays:
// a missing spec is Missing Unit Test whichever item flags it (references/walk.md Step 4). Returns how
// many findings changed.
function fixedLevel(addresses, fixed, current) {
  if (current === 'missing-unit-test') return current;
  const levels = addresses.map((address) => fixed[address] || fixed[address.split('#')[0]] || null);
  const known = levels.filter(Boolean);
  if (known.length === 0) return null;
  const candidates = levels.some((level) => !level) && current ? [...known, current] : known;
  return candidates.reduce((best, level) => (rulebook.severityRank[level] > rulebook.severityRank[best] ? level : best));
}

function rewriteSeverities(target, facts) {
  const { severity: fixed, severityInSpec } = rulesOf(facts);
  if (Object.keys(fixed).length === 0 && Object.keys(severityInSpec).length === 0) return 0;
  // In a spec file an item's `severityInSpec` replaces its fixed severity: a copy-pasted test is a
  // maintenance cost, not the High a duplicated production branch is (2026-10-30: 4 of 6 High).
  const fixedIn = (spec) => (spec && Object.keys(severityInSpec).length ? { ...fixed, ...severityInSpec } : fixed);
  const n = (target.files || []).length;
  const width = Math.max(2, String(n + 2).length);
  const stem = String(target.reportPath).replace(/\.md$/i, '');
  const byEmoji = new Map(render.severities.map((severity) => [severity.emoji, severity]));
  const byKey = new Map(render.severities.map((severity) => [severity.key, severity]));
  let changed = 0;
  for (let k = 1; k <= n + 1; k++) {
    const partPath = `${stem}.part${pad(k, width)}.md`;
    let text;
    try {
      text = fs.readFileSync(partPath, 'utf8');
    } catch {
      continue;
    }
    // Line chunks sit at the even indexes; the separators between them stay as they were.
    const chunks = text.split(/(\r?\n)/);
    const leads = [];
    let lead = null;
    let inRule = false;
    let comment = false;
    let section = '';
    for (let i = 0; i < chunks.length; i += 2) {
      const line = chunks[i].trim();
      if (comment) {
        if (line.includes('-->')) comment = false;
        continue;
      }
      if (line.startsWith('<!--')) {
        comment = !line.includes('-->');
        inRule = false;
        continue;
      }
      const severity = line.match(render.reSeverity);
      if (severity) {
        lead = { index: i, current: byEmoji.get(severity[1]).key, addresses: [], spec: rulebook.reSpecFile.test(section) };
        leads.push(lead);
        inRule = false;
        continue;
      }
      if (/^##\s/.test(line)) {
        section = line.replace(/^##\s+/, '').trim();
        lead = null;
        inRule = false;
        continue;
      }
      const field = line.match(/^-\s+\*\*([^*]+):\*\*\s?(.*)$/);
      const ruleText = field ? (field[1] === 'Reguła' ? field[2] : null) : (inRule && line ? line : null);
      if (field) inRule = field[1] === 'Reguła';
      else if (!line) inRule = false;
      if (lead && ruleText) {
        for (const segment of ruleText.split(';')) {
          const address = segment.trim().match(/^([a-z0-9][a-z0-9-]*)#(\d+)$/);
          if (address) lead.addresses.push(`${address[1]}#${address[2]}`);
        }
      }
    }
    let touched = 0;
    for (const { index, current, addresses, spec } of leads) {
      const level = fixedLevel(addresses, fixedIn(spec), current);
      if (!level || level === current || !byKey.has(level)) continue;
      const { emoji, label } = byKey.get(level);
      chunks[index] = `${chunks[index].match(/^\s*(?:-\s+)?/)[0]}${emoji} **${label}**`;
      touched++;
    }
    if (touched === 0) continue;
    fs.writeFileSync(partPath, chunks.join(''));
    changed += touched;
  }
  return changed;
}

// The coverage the assembly prints once the markers are counted: the finished report keeps
// the markers only under --with-checklist, so this line is where the run's summary reads them.
// A file whose only open items are the rulebook's prepared NIEZWERYFIKOWANE is walked in full:
// nothing was left that a review could have checked.
function coverageLine(target, facts = readFacts(target)) {
  const files = target.files || [];
  if (files.length === 0) return '';
  const width = Math.max(2, String(files.length + 2).length);
  const stem = String(target.reportPath).replace(/\.md$/i, '');
  const gaps = [];
  const { prepared } = rulesOf(facts);
  const preparedOpen = new Set();
  const runtimeOpen = new Set();
  let mechanical = 0;
  let withPrepared = 0;
  let withRuntime = 0;
  files.forEach((file, i) => {
    let text;
    try {
      text = fs.readFileSync(`${stem}.part${pad(i + 1, width)}.md`, 'utf8');
    } catch {
      return;
    }
    const scan = scanPart(text);
    const marker = scan.markers[0];
    if (!marker) return;
    if (marker.value === 'mechanical') {
      mechanical++;
      return;
    }
    const [checked, total] = marker.value.split('/').map((n) => Number(n.trim()));
    if (checked >= total) return;
    const openLines = scan.lines.filter((line) => !line.ticked);
    const open = openLines.flatMap((line) => (line.numbers || []).map((k) => `${line.id}#${k}`));
    // What no reading of the code can settle - the rulebook's prepared verdicts, and a reason of the
    // walker's own that names a tool not run or the running application - is no gap of the walk:
    // part-1 of a stacked run read 60/63 files over three dialog items only the app can answer.
    const runtime = new Set(openLines
      .filter((line) => runtimeReasons.some((prefix) => ((verdictOfLine(line) || {}).after || '').replace(/^:\s*/, '').toLowerCase().startsWith(prefix)))
      .flatMap((line) => (line.numbers || []).map((k) => `${line.id}#${k}`)));
    if (open.length > 0 && open.length === total - checked && open.every((address) => prepared[address] || runtime.has(address))) {
      if (open.some((address) => prepared[address])) withPrepared++;
      if (open.some((address) => !prepared[address])) withRuntime++;
      for (const address of open) (prepared[address] ? preparedOpen : runtimeOpen).add(address);
      return;
    }
    gaps.push(`${file.path} ${checked}/${total}`);
  });
  const full = files.length - gaps.length;
  const notes = [
    ...(mechanical ? [`w tym mechaniczne: ${mechanical}`] : []),
    ...(withPrepared ? [`w tym z samymi gotowymi NIEZWERYFIKOWANE (${compact([...preparedOpen])}): ${withPrepared}`] : []),
    ...(withRuntime ? [`w tym z otwartymi tylko dla narzędzia albo działającej aplikacji (${compact([...runtimeOpen])}): ${withRuntime}`] : []),
  ];
  return `check-part: pliki z pełnym przejściem checklisty: ${full}/${files.length}`
    + `${notes.length ? ` (${notes.join('; ')})` : ''}${gaps.length ? `; niepełne: ${gaps.join(', ')}` : ''}.`;
}

// A refused part is not lost: its text waits in the work folder (removed with it at the
// assembly), where an Edit fixes only what the check named and `--promote` checks it again and
// moves it into place - instead of the whole part written out once more.
function draftPathOf(target, partPath) {
  const workDir = target.workDir || String(target.reportPath).replace(/\.md$/i, '.work');
  return path.join(workDir, path.basename(partPath).replace(/\.md$/i, '.draft.md'));
}

function saveDraft(target, partPath, text) {
  try {
    const draft = draftPathOf(target, partPath);
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(draft, text);
    return draft;
  } catch {
    return null;
  }
}

function promoteCommand(contextPath, draft) {
  return `node "${__filename}" --context="${contextPath}" --promote="${draft}"`;
}

// A part lies in its run folder, `runs/<stamp>/<branchDir>/`, and the context in the
// cache folder of the run's FIRST target (review-context.cjs): the part's own branch
// first, then every other one, since a later target of a multi-branch run has its
// context in the first target's. Of several naming this report, the newest is the run's.
function findContextFor(partPath) {
  const m = path.basename(partPath).match(rePartName);
  if (!m) return null;
  const run = layout.runOf(partPath);
  if (!run) return null;
  const reportPath = path.join(run.dir, `${m[1]}.md`);
  // The context review-context.cjs named next to the report: one file to open, not every
  // context of the cache folder.
  try {
    const pointed = fs.readFileSync(path.join(path.dirname(reportPath), layout.contextPointerName), 'utf8').trim();
    if (pointed && reContextName.test(path.basename(pointed))) {
      const context = JSON.parse(fs.readFileSync(pointed, 'utf8'));
      const target = (context.targets || []).find((t) => t && t.reportPath && samePath(t.reportPath, reportPath));
      if (target) return { context, target, contextPath: pointed, mtime: fs.statSync(pointed).mtimeMs };
    }
  } catch {}
  const dirs = [layout.cacheDirOf(run.root, run.branchDir)];
  try {
    const cache = layout.cacheDirOf(run.root);
    for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
      const dir = path.join(cache, entry.name);
      if (entry.isDirectory() && entry.name !== run.branchDir) dirs.push(dir);
    }
  } catch {}
  let best = null;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!reContextName.test(name)) continue;
      const file = path.join(dir, name);
      let context;
      let mtime;
      try {
        context = JSON.parse(fs.readFileSync(file, 'utf8'));
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const target = (context.targets || []).find((t) => t && t.reportPath && samePath(t.reportPath, reportPath));
      if (target && (!best || mtime > best.mtime)) best = { context, target, contextPath: file, mtime };
    }
  }
  return best;
}

// A rule several items of one part broke is explained once: the later problems keep what is
// theirs (the address, the evidence, the quoted draft lines) and point back for the rest. Three
// rules made most of the refusals of two runs, many parts breaking one of them at several items,
// each time with the same 300 characters of explanation (2026-11-30, 2026-12-02).
const sameExplanation = 'jak wyżej';
function foldExplanations(problems) {
  const seen = new Set();
  return problems.map((problem) => {
    const m = String(problem).match(/^([\s\S]*?) - ([\s\S]*?)( \[szkic [\s\S]*\])?$/);
    if (!m || m[2].length < 80) return problem;
    if (!seen.has(m[2])) {
      seen.add(m[2]);
      return problem;
    }
    return `${m[1]} - ${sameExplanation}${m[3] || ''}`;
  });
}

function formatProblems(header, problems, notes = []) {
  const shown = foldExplanations(problems.slice(0, maxListed));
  return [
    header,
    ...shown.map((problem) => `- ${problem}`),
    ...(problems.length > shown.length ? [`- … i ${problems.length - shown.length} więcej`] : []),
    ...notes,
    'Nie odhaczaj niczego, czego nie sprawdziłeś: pozycja bez pewnego werdyktu to "[ ] <adres> <etykieta> — NIEZWERYFIKOWANE: <narzędzie: | poza recenzją: | działająca aplikacja:> <czego zabrakło>".',
    '',
  ].join('\n');
}

// What to do with the draft a refusal left: fix it in place, then move it.
function draftNotes(contextPath, draft, onlyTiming) {
  return [
    onlyTiming
      ? `Treść części czeka bez zmian w szkicu ${draft} - w następnej odpowiedzi przenieś go poleceniem:`
      : `Treść części czeka w szkicu ${draft}: przeczytaj go narzędziem Read (wystarczą linie do poprawy) i popraw narzędziem Edit tylko wskazane miejsca - wszystkie Edit tego szkicu w JEDNEJ wiadomości. Po każdym Edit hook sprawdza szkic jeszcze raz i przenosi go na miejsce części (wynik przychodzi w kontekście hooka); bez tego komunikatu przenieś go poleceniem:`,
    promoteCommand(contextPath, draft),
  ];
}

function readStdin(deadlineMs) {
  return new Promise((resolve) => {
    let text = '';
    const timer = setTimeout(() => resolve(text), deadlineMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(text); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(text); });
  });
}

// A shell command as its simple commands, each a list of words: quoted text joins its word,
// redirect operators are words of their own, and heredoc bodies are dropped - they are data.
function shellCommands(command) {
  const lines = String(command).split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    for (const heredoc of lines[i].matchAll(/(?<!<)<<(?!<)-?\s*\\?(['"]?)([^\s'"<>|;&()]+)\1/g)) {
      while (i + 1 < lines.length && lines[i + 1].replace(/^\t+/, '') !== heredoc[2]) i++;
      i++;
    }
  }
  const text = kept.join('\n');
  const commands = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      let quoted = '';
      for (i++; i < text.length && text[i] !== c; i++) {
        if (c === '"' && text[i] === '\\' && '$`"\\\n'.includes(text[i + 1])) i++;
        quoted += text[i];
      }
      word = (word || '') + quoted;
    } else if (c === '\\') {
      word = (word || '') + (text[++i] || '');
    } else if ('\n;|()'.includes(c) || (c === '&' && text[i + 1] !== '>')) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else if ('<>&'.includes(c)) {
      // The descriptor in front of an operator (the 2 of 2>) belongs to it, not to the words.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const operator = text.slice(i).match(/^(?:&>>?|<<<|<<-?|<>|<&|<|>>|>\||>&|>)/)[0];
      words.push(operator);
      i += operator.length - 1;
    } else {
      word = (word || '') + c;
    }
  }
  endCommand();
  return commands;
}

// Words the shell reads before the command itself: a compound's keyword, an assignment.
const shellKeywords = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '}', '!', 'time', 'command', 'builtin', 'exec', 'nohup']);

// A word as a path: Git Bash spells D:\x as /d/x, and `~` is the home folder. A word the shell
// has yet to expand (`$W`, `$(…)`, a backtick) is no path yet, and neither is a relative one
// in a folder only the shell knows: null.
function resolveWord(word, dir) {
  if (typeof word !== 'string' || word === '' || word === '-' || /[$`]/.test(word)) return null;
  let value = word === '~' || word.startsWith('~/') ? path.join(os.homedir(), word.slice(1)) : word;
  const drive = process.platform === 'win32' && value.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
  if (drive) value = `${drive[1]}:/${drive[2] || ''}`;
  if (!dir && !path.isAbsolute(value)) return null;
  return path.resolve(dir || '', value);
}

// The simple commands of a shell command with the folder each one runs in: `cd` and `pushd`
// move it, and a folder only the shell knows (`cd "$W"`, `cd -`, `popd`) leaves it unknown.
function shellSteps(command, cwd) {
  const steps = [];
  let dir = cwd || process.cwd();
  for (const raw of shellCommands(command)) {
    let start = 0;
    while (start < raw.length && (shellKeywords.has(raw[start]) || /^\w+=/.test(raw[start]))) start++;
    const words = raw.slice(start);
    if (!words.length) continue;
    steps.push({ words, cwd: dir });
    if (words[0] === 'cd' || words[0] === 'pushd') {
      const args = words.slice(1).filter((word) => !/^-[LPe@]+$/.test(word));
      dir = args.length ? resolveWord(args[0], dir) : (words[0] === 'cd' ? os.homedir() : null);
    } else if (words[0] === 'popd') {
      dir = null;
    }
  }
  return steps;
}

// Where a shell command writes, each target with the folder its command runs in: redirect
// targets, the files of tee, the last path of cp, mv or install, and every path an in-place sed
// or perl rewrites.
function shellWrites(command, cwd) {
  const targets = [];
  for (const { words, cwd: dir } of shellSteps(command, cwd)) {
    const add = (word) => {
      if (typeof word === 'string' && word !== '') targets.push({ word, dir });
    };
    const args = [];
    for (let i = 0; i < words.length; i++) {
      if (/^(?:>|>>|>\||>&|&>|&>>|<>)$/.test(words[i])) add(words[++i]);
      else if (/^(?:<|<&|<<|<<-|<<<)$/.test(words[i])) i++;
      else args.push(words[i]);
    }
    const name = args.length ? path.basename(args[0]) : '';
    const paths = args.slice(1).filter((arg) => !arg.startsWith('-'));
    if (name === 'tee') paths.forEach(add);
    else if (['cp', 'mv', 'install'].includes(name)) add(paths[paths.length - 1]);
    else if (['sed', 'perl'].includes(name) && args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg))) paths.forEach(add);
  }
  return targets;
}

// A part written from the shell - cat > part <<'EOF', tee, cp or mv into it, sed -i on it - never
// reaches the check: the hook sees a command, not the part. A long part does not fit on a command
// line either, and the review's own quotes break the heredoc. So the command is refused whole.
function shellPartWrite(command, cwd) {
  const parts = new Set();
  for (const { word, dir } of shellWrites(command, cwd)) {
    const file = resolveWord(word, dir);
    const name = path.basename(file || word);
    // A target the shell has yet to expand, or one written from a folder only the shell knows,
    // is judged by its name: a part's name is enough to refuse it.
    if (rePartName.test(name) && (file === null || findContextFor(file))) parts.add(name);
  }
  if (parts.size === 0) return null;
  return [
    `Polecenie NIE zostało wykonane: zapisuje ${[...parts].join(', ')} z powłoki (codeReview references/walk.md, Step 3 point 4).`,
    'Część zapisuje się tylko narzędziem Write, a poprawkę narzędziem Edit: zapis z powłoki (przekierowanie, heredoc, tee, cp, mv, sed -i) omija kontrolę formatu części, a długa część nie mieści się w wierszu polecenia.',
    'Zapisz całą część jednym wywołaniem Write.',
    '',
  ].join('\n');
}

// Every redirect but `<`, which feeds the command the file after it.
const reShellRedirect = /^(?:>|>>|>\||>&|&>|&>>|<>|<&|<<|<<-|<<<)$/;

// Commands that print what they read. A search (grep) or a count (wc) is not the file.
const shellReaders = new Set([
  'cat', 'head', 'tail', 'sed', 'awk', 'gawk', 'nl', 'less', 'more', 'bat', 'batcat', 'tac', 'cut', 'od', 'xxd',
  'hexdump', 'strings', 'pr', 'fold', 'column', 'paste', 'rev', 'sort', 'uniq', 'expand', 'fmt', 'iconv',
]);

// `{a,b}` as bash expands it before globbing, one group at a time; `${f}` has no comma and stays.
function expandBraces(word) {
  const m = word.match(/^(.*?)(?<!\$)\{([^{}]*,[^{}]*)\}(.*)$/);
  if (!m) return [word];
  return m[2].split(',').flatMap((choice) => expandBraces(m[1] + choice + m[3]));
}

function globRegex(segment) {
  let re = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    const end = c === '[' ? segment.indexOf(']', i + 2) : -1;
    if (c === '*') re += '[^/\\\\]*';
    else if (c === '?') re += '[^/\\\\]';
    else if (end !== -1) {
      const body = segment.slice(i + 1, end);
      re += `[${body[0] === '!' ? `^${body.slice(1)}` : body}]`;
      i = end;
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, (x) => `\\${x}`);
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

// The files an absolute glob matches, segment by segment; a `*` passes over dot files, as in bash.
function globFiles(pattern) {
  const { root } = path.parse(pattern);
  let current = [root];
  for (const segment of pattern.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    if (!/[*?[]/.test(segment)) {
      current = current.map((dir) => path.join(dir, segment));
      continue;
    }
    const re = globRegex(segment);
    const next = [];
    for (const dir of current) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) if (re.test(name) && (segment.startsWith('.') || !name.startsWith('.'))) next.push(path.join(dir, name));
    }
    current = next;
  }
  return current.filter((file) => fs.existsSync(file));
}

// A word as the words bash hands the command: braces and globs expanded against the disk, a
// relative glob's matches kept relative, a glob matching nothing passed on as written.
function expandWord(word, dir) {
  const words = [];
  for (const choice of expandBraces(word)) {
    const pattern = /[*?[]/.test(choice) ? resolveWord(choice, dir) : null;
    const matches = pattern ? globFiles(pattern) : [];
    if (!matches.length) {
      words.push(choice);
      continue;
    }
    const relative = !path.isAbsolute(choice) && !/^[~/]/.test(choice);
    words.push(...matches.map((file) => (relative ? path.relative(dir, file).replace(/\\/g, '/') : file)));
  }
  return words;
}

// What a review in progress reads with Read - each reviewed file and the content, diff and bundles
// its context made of it - for every target of the given contexts whose work folder is still on
// disk. Keyed by path, with the name the refusal shows.
function guardedFiles(contextPaths) {
  const guarded = new Map();
  const add = (file, name) => {
    if (typeof file === 'string' && file && !guarded.has(pathKey(file))) guarded.set(pathKey(file), name);
  };
  for (const contextPath of contextPaths) {
    let context;
    try {
      context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    } catch {
      continue;
    }
    for (const target of context.targets || []) {
      if (!target || !target.workDir || !fs.existsSync(target.workDir)) continue;
      for (const file of target.files || []) {
        if (context.project && file.path) add(path.resolve(context.project, file.path), file.path);
        for (const key of ['contentPath', 'diffPath', 'bundlePath']) add(file[key], path.basename(String(file[key])));
      }
      for (const key of ['crossBundlePath', 'factsPath']) add(target[key], path.basename(String(target[key])));
    }
  }
  return guarded;
}

// The run a session reviews: review-hooks.cjs ties a session to a run when it reads the run's
// context JSON or one of its bundles. A session tied to no run is guarded by nothing, so the work
// folder an interrupted run left on disk never refuses a command of another session.
function boundContextPath(sessionId, env = process.env) {
  try {
    const hooks = require('./review-hooks.cjs');
    const file = hooks.statePath(sessionId, env);
    const state = file ? hooks.readState(file) : null;
    return state ? state.contextPath : null;
  } catch {
    return null;
  }
}

// `sed -n '<N>p' <file>` on a line Read cuts short is the one read the shell keeps.
function longLineRead(words, file) {
  const scripts = [];
  for (let i = 1; i < words.length; i++) {
    if (reShellRedirect.test(words[i])) i++;
    else if (!words[i].startsWith('-')) scripts.push(words[i]);
  }
  const quiet = words.some((word) => /^-[a-zA-Z]*n[a-zA-Z]*$|^--(?:quiet|silent)$/.test(word));
  const m = scripts.length === 2 && scripts[0].match(/^(\d+)p$/);
  if (words[0] !== 'sed' || !quiet || !m) return false;
  try {
    const line = fs.readFileSync(file, 'utf8').split(/\r?\n/)[Number(m[1]) - 1];
    return line !== undefined && line.length > readLineLimit;
  } catch {
    return false;
  }
}

const grepNames = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag']);
// Patterns that match every line (or every non-empty one): such a grep prints the file.
const reAllLines = /^(?:|\^|\$|\.|\.\*|\^\.\*|\.\*\$|\^\.\*\$|\^\.|\.\+)$/;
const reEmptyLine = /^\^(?:\\s\*|\[\[:space:\]\]\*|\s\*)?\$$/;

// The files a grep prints whole: a pattern every line matches, or an inverted empty-line pattern.
// A count or a list of names (-c, -l, -L, -q) prints no line of the file.
function grepWholeFiles(words) {
  let pattern = null;
  let invert = false;
  const files = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (reShellRedirect.test(word) || word === '<') {
      i++;
      continue;
    }
    if (word === '-e' || word === '--regexp') {
      pattern = words[++i];
      continue;
    }
    if (word.startsWith('--regexp=')) {
      pattern = word.slice('--regexp='.length);
      continue;
    }
    if (word.startsWith('-') && word !== '-') {
      if (/^-[a-zA-Z]*[clLq]|^--(?:count|files-with-matches|files-without-match|quiet|silent)$/.test(word)) return [];
      if (/^-[a-zA-Z]*v/.test(word) || word === '--invert-match') invert = true;
      if (/^-[ABCmdDf]$/.test(word)) i++;
      continue;
    }
    if (pattern === null) pattern = word;
    else files.push(word);
  }
  if (pattern === null) return [];
  return (invert ? reEmptyLine.test(pattern) : reAllLines.test(pattern)) ? files : [];
}

// The files `find` hands to a printing command (-exec cat {} ;): under its start folders, named by
// its -name patterns (every file when it has none).
function findExecScope(words, dir) {
  const k = words.findIndex((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word));
  if (k < 0 || !shellReaders.has(path.basename(String(words[k + 1] || '')).replace(/\.exe$/i, ''))) return null;
  const roots = [];
  let i = 1;
  for (; i < words.length && !/^[-(!]/.test(words[i]); i++) roots.push(words[i]);
  const names = [];
  for (; i < words.length; i++) if (/^-i?name$/.test(words[i])) names.push({ glob: words[i + 1], insensitive: words[i] === '-iname' });
  return { roots: (roots.length ? roots : ['.']).map((root) => resolveWord(root, dir)).filter(Boolean), names };
}

const reScriptRunner = /^(?:node|python3?|py|perl|ruby|bun|deno)$/;
const reScriptRead = /readFileSync|readFile\(|createReadStream|open\(|read_text|readlines|File\.read|slurp/;

// The files an inline script (`node -e`, `python -c`, …) reads by a path it spells out.
function scriptReads(words, dir) {
  const files = [];
  for (let i = 1; i < words.length; i++) {
    if (!/^(?:-e|-c|-p|-pe|-ne|--eval|--print)$/.test(words[i])) continue;
    const code = String(words[i + 1] || '');
    if (!reScriptRead.test(code)) continue;
    for (const m of code.matchAll(/(['"`])([^'"`\n]+?)\1/g)) {
      const file = resolveWord(m[2].replace(/\\\\/g, '\\'), dir);
      if (file) files.push(file);
    }
  }
  return files;
}

const globMatch = (glob, name, insensitive) => {
  const re = new RegExp(`^${String(glob).replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, insensitive ? 'i' : '');
  return re.test(name);
};

// A reviewed file printed from the shell - cat -n, head, sed -n, a for loop over the files, a grep
// every line matches, xargs or find -exec feeding a printing command, a while-read loop, an inline
// script reading it - reaches the reviewer compressed on its way back and without the line numbers
// Read gives and a part cites. Only the session reviewing the run is held to it; the command is
// refused whole, before it runs.
function shellReviewRead(command, cwd, sessionId = null, env = process.env) {
  const loops = new Map();
  const reads = [];
  const finds = [];
  const mentioned = [];
  let viaXargs = false;
  for (const { words, cwd: dir } of shellSteps(command, cwd)) {
    if (words[0] === 'for' && words[2] === 'in') {
      loops.set(words[1], words.slice(3).flatMap((word) => expandWord(word, dir)));
      continue;
    }
    for (const word of words) {
      for (const choice of expandWord(word, dir)) {
        const file = resolveWord(choice, dir);
        if (file) mentioned.push(file);
      }
    }
    const name = path.basename(words[0]).replace(/\.exe$/i, '');
    if (name === 'xargs' && words.slice(1).some((word) => shellReaders.has(path.basename(word).replace(/\.exe$/i, '')))) viaXargs = true;
    if (name === 'find') {
      const scope = findExecScope(words, dir);
      if (scope) finds.push(scope);
      continue;
    }
    // `done < file` feeds a while-read loop that prints the file line by line.
    if (name === 'done' && words.includes('<')) {
      const file = resolveWord(words[words.indexOf('<') + 1], dir);
      if (file) reads.push({ file, step: [name] });
      continue;
    }
    if (reScriptRunner.test(name)) {
      for (const file of scriptReads(words, dir)) reads.push({ file, step: [name] });
      continue;
    }
    if (grepNames.has(name)) {
      for (const word of grepWholeFiles(words)) {
        for (const choice of expandWord(word, dir)) {
          const file = resolveWord(choice, dir);
          if (file) reads.push({ file, step: [name] });
        }
      }
      continue;
    }
    // An in-place sed rewrites the file instead of printing it.
    if (!shellReaders.has(name) || (name === 'sed' && words.some((word) => /^-[a-zA-Z]*i|^--in-place/.test(word)))) continue;
    const step = [name, ...words.slice(1)];
    for (let i = 1; i < words.length; i++) {
      let word = words[i];
      if (reShellRedirect.test(word)) {
        i++;
        continue;
      }
      if (word === '<') word = words[++i];
      else if (word.startsWith('-')) continue;
      if (typeof word !== 'string') continue;
      // `$f` of a `for f in …` stands for each of the loop's words.
      const variable = [...word.matchAll(/\$\{?(\w+)\}?/g)].map((v) => v[1]).find((v) => loops.has(v));
      const choices = variable
        ? loops.get(variable).map((value) => word.replace(new RegExp(`\\$\\{${variable}\\}|\\$${variable}(?!\\w)`, 'g'), () => value))
        : expandWord(word, dir);
      for (const choice of choices) {
        const file = resolveWord(choice, dir);
        if (file) reads.push({ file, step });
      }
    }
  }
  if (!reads.length && !finds.length && !viaXargs) return null;
  const contextPath = boundContextPath(sessionId, env);
  if (!contextPath) return null;
  const guarded = guardedFiles([contextPath]);
  const hits = new Set();
  for (const { file, step } of reads) {
    const name = guarded.get(pathKey(file));
    if (name !== undefined && !longLineRead(step, file)) hits.add(name);
  }
  // xargs prints what the command before it names: any guarded file the command spells out.
  if (viaXargs) {
    for (const file of mentioned) {
      const name = guarded.get(pathKey(file));
      if (name !== undefined) hits.add(name);
    }
  }
  for (const { roots, names } of finds) {
    for (const [key, name] of guarded) {
      const under = roots.some((root) => key === pathKey(root) || key.startsWith(`${pathKey(root)}${path.sep}`) || key.startsWith(`${pathKey(root)}/`));
      const base = path.basename(key);
      if (under && (!names.length || names.some(({ glob, insensitive }) => globMatch(glob, base, insensitive || process.platform === 'win32')))) hits.add(name);
    }
  }
  if (hits.size === 0) return null;
  const shown = [...hits].slice(0, 5).join(', ') + (hits.size > 5 ? `, … (${hits.size} razem)` : '');
  const asRead = sedAsRead(command, cwd);
  return [
    `Polecenie NIE zostało wykonane: wypisuje z powłoki plik recenzji: ${shown} (codeReview references/walk.md, Step 3).`,
    'Recenzowany plik, jego diff i paczkę czyta się narzędziem Read (offset i limit dla fragmentu): wynik powłoki wraca skompresowany i bez numerów linii, które cytuje część.',
    ...(asRead.length ? [`Zamiast tego sed, w jednej wiadomości: ${asRead.join('; ')}.`] : []),
    `Szukanie (grep ze wzorcem) i liczenie (wc, grep -c) przechodzą. Jedyny odczyt z powłoki to linia dłuższa niż ${readLineLimit} znaków, którą Read ucina: sed -n '<N>p' <plik>.`,
    '',
  ].join('\n');
}

// The targets of the run a session reviews that read a revision other than the working tree: a
// branch target with its own snapshot (`snapshotDir` - a staged or folder review reads the
// project itself), its work folder still on disk.
function snapshotTargets(contextPath) {
  let context;
  try {
    context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  } catch {
    return { project: null, targets: [] };
  }
  const project = typeof context.project === 'string' ? path.resolve(context.project) : null;
  const targets = (context.targets || []).filter((t) => t && t.workDir && t.snapshotDir && fs.existsSync(t.workDir)
    && (!project || !samePath(t.snapshotDir, project)));
  return { project, targets };
}

const gitReaders = new Set(['grep', 'show', 'cat-file', 'blame', 'diff', 'archive']);
const isUnder = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// What git subcommand a `git …` command runs: the first word after the options of git itself.
function gitSubcommand(words) {
  for (let i = 1; i < words.length; i++) {
    if (words[i] === '-C' || words[i] === '-c' || words[i] === '--git-dir' || words[i] === '--work-tree') {
      i++;
      continue;
    }
    if (words[i].startsWith('-')) continue;
    return words[i];
  }
  return null;
}

// A shell read of another revision while a branch review runs: git reading content (`git grep`,
// `git show`, `git diff`, `git log -p`, …), or a recursive grep of the project's working tree,
// which holds whatever is checked out - in a stacked review the stack's last part. 19 lookups of a
// 188-file run read one of them (2026-10-30). The snapshot is the reviewed commit as plain files.
function shellOtherRevision(command, cwd, sessionId = null, env = process.env) {
  const contextPath = boundContextPath(sessionId, env);
  if (!contextPath) return null;
  const { project, targets } = snapshotTargets(contextPath);
  if (!project || targets.length === 0) return null;
  let what = null;
  for (const { words, cwd: dir } of shellSteps(command, cwd)) {
    const name = path.basename(words[0]).replace(/\.exe$/i, '');
    if (name === 'git') {
      const sub = gitSubcommand(words);
      if (gitReaders.has(sub) || (sub === 'log' && words.some((word) => /^(?:-p|--patch|-S.*|-G.*|-L.*)$/.test(word)))) {
        what = `git ${sub}`;
        break;
      }
      continue;
    }
    if (!grepNames.has(name)) continue;
    const recursive = name === 'rg' || name === 'ag' || words.some((word) => /^-[a-zA-Z]*[rR]/.test(word) || word === '--recursive' || word === '--dereference-recursive');
    if (!recursive) continue;
    // The folders it searches: every word after the pattern, or the folder it runs in.
    const operands = [];
    let pattern = false;
    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      if (reShellRedirect.test(word) || word === '<') {
        i++;
        continue;
      }
      if (word === '-e' || word === '--regexp' || word === '-f') {
        pattern = true;
        i++;
        continue;
      }
      if (word.startsWith('-')) {
        if (/^-[ABCmdD]$|^--(?:include|exclude|exclude-dir|glob|type)$/.test(word)) i++;
        continue;
      }
      if (!pattern) pattern = true;
      else operands.push(word);
    }
    const folders = (operands.length ? operands : ['.']).map((word) => resolveWord(word, dir)).filter(Boolean);
    const allowed = (file) => isUnder(file, path.join(project, '.claude')) || targets.some((t) => isUnder(file, path.resolve(t.snapshotDir)) || isUnder(file, path.resolve(t.workDir)));
    const stray = folders.find((folder) => (isUnder(folder, project) || isUnder(project, folder)) && !allowed(folder));
    if (stray) {
      what = `${name} po ${path.relative(project, stray).replace(/\\/g, '/') || 'katalogu projektu'}`;
      break;
    }
  }
  if (!what) return null;
  const where = targets.map((t) => `${t.branch}: ${String(t.snapshotDir).replace(/\\/g, '/')}${t.revision ? ` (${t.revision.slice(0, 9)})` : ''}`).join('; ');
  return [
    `Polecenie NIE zostało wykonane: w trakcie recenzji gałęzi ${what} czyta inną rewizję niż recenzowana - drzewo robocze albo gałąź, którą przesunął kolejny commit lub kolejna część stosu (codeReview references/walk.md, Step 3).`,
    `Szukaj narzędziem Grep albo Glob w target.snapshotDir - recenzowanym commicie jako zwykłych plikach: ${where}. Ścieżka po snapshotDir to ścieżka w repozytorium; treść i diff pliku są w workDir.`,
    '',
  ].join('\n');
}

// The shell of a sub-agent that walks or crosses a branch target (review-hooks.cjs ties an agent to
// the target whose bundle it read): the doh scripts, and `sed -n '<N>p'` of a line a Read cuts.
// Of 248 Bash calls the walkers of a 174-file run made, 195 were greps and 16 printed files - output
// that comes back compressed and without the line numbers a part cites, and one `git diff` named
// the wrong base (2026-11-02). The tools do all of it: Grep over snapshotDir, Glob, Read.
const walkerShellNames = new Set(['cd', 'echo', 'true', 'wc']);
// The scripts of other skills the walk's rules send a reviewer to (references/walk.md Step 3: who
// uses a symbol in the parts stacked above). Refused with the rest, the call cost 20 turns of two
// runs, and one item was left NIEZWERYFIKOWANE with the refusal as its reason (2026-11-30).
const walkerForeignScripts = [path.join(__dirname, '..', '..', 'fixPr', 'scripts', 'symbol-uses.cjs')];
// What may stand after a pipe to shorten a script's output: it reads no file of its own.
const walkerFilterNames = new Set(['head', 'tail']);
const isStdinFilter = (words) => words.slice(1).every((word, i, rest) => /^-/.test(word) || (/^\+?\d+$/.test(word) && /^-[nc]$/.test(rest[i - 1] || '')));

// The Read that prints what a refused `sed -n '<A>,<B>p' <file>` asked for, so the next call is right.
function sedAsRead(command, cwd) {
  const out = [];
  for (const { words, cwd: dir } of shellSteps(command, cwd)) {
    if (path.basename(words[0]).replace(/\.exe$/i, '') !== 'sed') continue;
    const operands = words.slice(1).filter((word) => !word.startsWith('-'));
    const file = operands.length === 2 ? resolveWord(operands[1], dir) : null;
    if (!file) continue;
    for (const range of operands[0].split(';')) {
      const m = range.trim().match(/^(\d+)(?:,(\d+))?p$/);
      if (m) out.push(`Read ${file.replace(/\\/g, '/')} (offset ${m[1]}, limit ${Math.max(1, Number(m[2] || m[1]) - Number(m[1]) + 1)})`);
    }
  }
  return out;
}

function shellWalkerOnly(command, cwd, input = {}, env = process.env) {
  const agent = input && input.agent_id ? String(input.agent_id) : '';
  if (!agent) return null;
  let state = null;
  try {
    const hooks = require('./review-hooks.cjs');
    const file = hooks.statePath(input.session_id, env);
    state = file ? hooks.readState(file) : null;
  } catch {}
  const workDir = state && state.agents ? state.agents[agent] : null;
  if (!workDir) return null;
  const { project, targets } = snapshotTargets(state.contextPath);
  const target = targets.find((t) => samePath(t.workDir, workDir));
  if (!project || !target) return null;
  const scripts = path.join(__dirname);
  const steps = shellSteps(command, cwd);
  const allowed = steps.every(({ words, cwd: dir }, k) => {
    const name = path.basename(words[0]).replace(/\.exe$/i, '');
    if (walkerShellNames.has(name)) return true;
    if (walkerFilterNames.has(name)) return k > 0 && isStdinFilter(words);
    if (name === 'node') {
      const script = words.slice(1).find((word) => !word.startsWith('-'));
      const file = script ? resolveWord(script, dir) : null;
      return !!file && (isUnder(file, scripts) || walkerForeignScripts.some((known) => samePath(known, file)))
        && !words.some((word) => /^(?:-e|-p|--eval|--print)$/.test(word));
    }
    if (name === 'sed') {
      const operands = words.slice(1).filter((word) => !word.startsWith('-'));
      const file = operands.length === 2 ? resolveWord(operands[1], dir) : null;
      return !!file && longLineRead(words, file);
    }
    return false;
  });
  if (allowed) return null;
  const reads = sedAsRead(command, cwd);
  return [
    `Polecenie NIE zostało wykonane: agent recenzji gałęzi ${target.branch || ''} używa Bash tylko do skryptów doh (node "${scripts.replace(/\\/g, '/')}/<skrypt>.cjs") i do sed -n '<N>p' <plik> na linii dłuższej niż ${readLineLimit} znaków, którą Read ucina (codeReview references/walk.md, Step 3).`,
    ...(reads.length ? [`Zamiast tego sed, w jednej wiadomości: ${reads.join('; ')}.`] : []),
    `Szukaj narzędziem Grep (path: ${String(target.snapshotDir).replace(/\\/g, '/')} - recenzowana rewizja${target.revision ? ` ${target.revision.slice(0, 9)}` : ''}), listuj Glob, czytaj Read (offset i limit). Diff pliku jest w jego diffPath, policzony względem bazy celu${target.baseBranch ? ` ${target.baseBranch}` : ''}.`,
    'Wynik powłoki wraca skompresowany i bez numerów linii, które cytuje część.',
    '',
  ].join('\n');
}

// Two findings of one part over the same lines: under the two sides of a `sameAs` pair, one
// defect reported twice, most likely; under two instructions no pair links, possibly one defect
// seen from two rules (a hard-coded label is an i18n, a general and a models finding at once).
// Named, not refused - the lines may hold two. Two items of one instruction are two requirements.
function sameDefectNotes(report, rules) {
  const notes = [];
  const idsOf = (addresses) => new Set(addresses.map((address) => address.split('#')[0]));
  for (const section of report.files) {
    const findings = section.findings;
    for (let i = 0; i < findings.length; i++) {
      for (let j = i + 1; j < findings.length; j++) {
        const a = lineSet(findings[i].lines);
        const b = lineSet(findings[j].lines);
        if (a.size === 0 || a.size !== b.size || ![...a].every((k) => b.has(k))) continue;
        const mine = addressesOf(findings[i]);
        const other = addressesOf(findings[j]);
        const pair = mine.flatMap((x) => ((rules.sameAs || {})[x] || []).filter((y) => other.includes(y)).map((y) => `${x} i ${y}`));
        if (pair.length) {
          notes.push(`${section.path}: dwa znaleziska z pola Linia "${findings[i].lines}" pod ${pair[0]} - paczka oznacza te pozycje "ta sama wada". Jeśli to jedna wada, scal je jednym Edit tej części: jedno znalezisko, oba adresy w polu Reguła (najbardziej szczegółowy pierwszy).`);
          continue;
        }
        const otherIds = idsOf(other);
        if (mine.length === 0 || other.length === 0 || [...idsOf(mine)].some((id) => otherIds.has(id))) continue;
        notes.push(`${section.path}: dwa znaleziska z tym samym polem Linia "${findings[i].lines}" (${mine.join('; ')} oraz ${other.join('; ')}). Jeśli to jedna wada widziana z dwóch instrukcji, scal je jednym Edit tej części: jedno znalezisko, wszystkie adresy w polu Reguła (najbardziej szczegółowy pierwszy); dwie różne wady na tych samych liniach zostaw.`);
      }
    }
  }
  return notes;
}

// What a part's checklist block gets wrong only in form, put right before it is checked: a
// verdict's box that contradicts its word (`[ ]` on OK, NARUSZENIE or BRAMKA, `[x]` on
// NIEZWERYFIKOWANE) and a NIEZWERYFIKOWANE whose reason lost its colon. Each of these used
// to cost a refused part and a rewrite, though the walk behind it was complete and the line
// says unambiguously what it means. Anything that changes what a line SAYS - its address,
// its evidence, its reason - is the walker's, and stays a refusal. Returns the text and the
// fixes made, as `<address>: <what>`.
function normalizePart(text) {
  const fixes = [];
  let inBlock = false;
  const lines = String(text).split('\n').map((line) => {
    if (/^\s*<!--\s*(?:checklist|questions|unverified):/.test(line)) inBlock = true;
    else if (inBlock && /^\s*-->/.test(line)) inBlock = false;
    if (!inBlock) return line;
    // The skeleton's note on a line of several items, copied along with the line.
    if (line.includes(bundle.skeletonRangeNote.trim())) line = line.split(bundle.skeletonRangeNote.trim()).join('').replace(/\s+$/, '');
    const m = line.match(/^(\s*)\[( |x|X)\](\s+)(\S+)(.*)$/);
    if (!m) return line;
    const verdict = m[5].match(reVerdict);
    if (!verdict) return line;
    let [, indent, box, gap, address, rest] = m;
    const word = verdict[1];
    if (word === 'NIEZWERYFIKOWANE' && box !== ' ') {
      box = ' ';
      fixes.push(`${address}: [x] przy NIEZWERYFIKOWANE zamienione na [ ]`);
    } else if (word !== 'NIEZWERYFIKOWANE' && box === ' ') {
      box = 'x';
      fixes.push(`${address}: [ ] przy ${word} zamienione na [x]`);
    }
    if (word === 'NIEZWERYFIKOWANE') {
      const at = rest.search(/NIEZWERYFIKOWANE(?![\p{L}\p{N}_])/u) + 'NIEZWERYFIKOWANE'.length;
      const tail = rest.slice(at);
      if (/^\s+(narzędzie:|poza recenzją:|działająca aplikacja:)/.test(tail)) {
        rest = `${rest.slice(0, at)}:${tail}`;
        fixes.push(`${address}: dodany dwukropek po NIEZWERYFIKOWANE`);
      }
    }
    return `${indent}[${box === 'X' ? 'x' : box}]${gap}${address}${rest}`;
  });
  return { text: lines.join('\n'), fixes };
}

// What the script knows of a file's part before its walker writes it, put in where the walker
// left it out: the prepared NIEZWERYFIKOWANE of each plan item that has one (no review can do
// better, and until 0.26 every walker copied it by hand), and the coverage marker after the
// block, whose numbers the assembly counts anyway. A part with no block, or with two, is left
// as it is - what it is missing is the walk, not a line. Returns the text and the fixes.
// The address spec of a block line rewritten to `numbers`: `general#1-3,#5`.
function withNumbers(line, id, numbers) {
  const spec = rulebook.formatItemSpec([...numbers].sort((a, b) => a - b)).replace(/,/g, ',#');
  return line.replace(new RegExp(`(\\]\\s+)${id.replace(/[-]/g, '\\-')}#[\\d,#\\s-]*\\d`), `$1${id}#${spec}`);
}

function fillPart(context, target, partPath, text, facts) {
  const m = path.basename(partPath).match(rePartName);
  const number = m ? Number(m[2]) : 0;
  const file = (target.files || [])[number - 1];
  if (!file) return { text, fixes: [] };
  const plan = planItems(context, file);
  const scan = scanPart(text);
  if (!plan || scan.blocks.length !== 1) return { text, fixes: [] };
  const { prepared } = rulesOf(facts);
  const lines = String(text).split('\n');
  const open = lines.findIndex((line) => render.reChecklistOpen.test(line.trim()));
  let close = -1;
  for (let i = open + 1; open >= 0 && i < lines.length; i++) {
    if (lines[i].includes('-->')) {
      close = i;
      break;
    }
  }
  if (close < 0) return { text, fixes: [] };
  const fixes = [];
  const indent = (lines[open].match(/^\s*/) || [''])[0];
  // A range a plan narrowed: `component-template#1-21` over a plan without #6 is the walker's
  // `brak wystąpień` or `BRAMKA` written across a gap the plan has - the same verdict on the plan's
  // items, so the line keeps only them. A line with evidence of its own stays as it is.
  const narrowed = [];
  for (const line of scan.lines) {
    const verdict = verdictOfLine(line);
    if (!verdict || !line.numbers || line.numbers.length < 2) continue;
    const absence = verdict.word === 'BRAMKA' || (verdict.word === 'OK' && /^\(\s*(?:brak wystąpień|statyczna: czysto)[^)]*\)\s*$/i.test(verdict.after));
    const kept = line.numbers.filter((k) => plan.has(`${line.id}#${k}`));
    if (!absence || kept.length === line.numbers.length || kept.length === 0) continue;
    const at = line.lineNo - 1;
    lines[at] = withNumbers(lines[at], line.id, kept);
    narrowed.push(...line.numbers.filter((k) => !kept.includes(k)).map((k) => `${line.id}#${k}`));
  }
  if (narrowed.length) fixes.push(`${compact(narrowed)}: spoza planu pliku - zakres zawężony do planu`);
  const covered = new Set(scan.lines.flatMap((line) => (line.numbers || []).map((k) => `${line.id}#${k}`)));
  // The items the script closed (review-bundle.cjs bindFile `closed`) and the walker left out: into
  // the instruction's BRAMKA line when it gated the instruction, else one OK line per instruction.
  const closed = ((facts && facts.files[file.path] && facts.files[file.path].closed) || []).filter((address) => plan.has(address) && !covered.has(address));
  const closedLines = [];
  if (closed.length) {
    const byId = new Map();
    for (const address of closed) {
      const [id, n] = address.split('#');
      byId.set(id, [...(byId.get(id) || []), Number(n)]);
    }
    for (const [id, numbers] of byId) {
      const gate = scan.lines.find((line) => line.id === id && (verdictOfLine(line) || {}).word === 'BRAMKA');
      if (gate) {
        lines[gate.lineNo - 1] = withNumbers(lines[gate.lineNo - 1], id, [...gate.numbers, ...numbers]);
        continue;
      }
      const untouched = new Set((facts && facts.files[file.path] && facts.files[file.path].closedUntouched) || []);
      const settled = new Set((facts && facts.files[file.path] && facts.files[file.path].closedStatic) || []);
      const evidence = [bundle.closedEvidence, bundle.closedUntouchedEvidence, bundle.closedStaticEvidence];
      const groupOf = (k) => (settled.has(`${id}#${k}`) ? 2 : untouched.has(`${id}#${k}`) ? 1 : 0);
      const kinds = [0, 1, 2].map((j) => numbers.filter((k) => groupOf(k) === j));
      kinds.forEach((group, j) => {
        if (group.length) closedLines.push(`${indent}[x] ${id}#${rulebook.formatItemSpec(group).replace(/,/g, ',#')} — OK (${evidence[j]})`);
      });
    }
    fixes.push(`${compact(closed)}: dopisane pozycje zamknięte przez skrypt (przedmiotu brak w pliku albo ${staticClean})`);
  }
  const missing = [...plan].filter((address) => prepared[address] && !covered.has(address));
  // The verdicts the read hook carried from an earlier part of the stack (stack-carry.cjs) and the
  // walker left out - a line of the walker's own wins.
  const record = require('./stack-carry.cjs').readCarried(target.workDir, number, m[2].length);
  const carried = record ? Object.keys(record.lines).filter((address) => plan.has(address) && !covered.has(address) && !prepared[address]) : [];
  const added = [
    ...closedLines,
    ...missing.map((address) => `${indent}[ ] ${address} — NIEZWERYFIKOWANE: ${prepared[address]}`),
    ...carried.map((address) => `${indent}${record.lines[address]}`),
  ];
  if (carried.length) fixes.push(`${compact(carried)}: dopisane werdykty z poprzedniej części stosu`);
  if (added.length) {
    // Before the closing line, or after the last item when the item and `-->` share a line.
    const at = lines[close].trim().startsWith('-->') ? close : close + 1;
    if (at === close + 1) lines[close] = lines[close].replace(/\s*-->\s*$/, '');
    lines.splice(at, 0, ...added, ...(at === close + 1 ? [`${indent}-->`] : []));
    if (missing.length) fixes.push(`${compact(missing)}: dopisany gotowy werdykt z paczki`);
  }
  if (scan.markers.length === 0) {
    const end = lines.findIndex((line, i) => i > open && line.includes('-->'));
    const ticked = new Set(scanPart(lines.join('\n')).lines.filter((line) => line.ticked).flatMap((line) => (line.numbers || []).map((k) => `${line.id}#${k}`)));
    const checked = [...plan].filter((address) => ticked.has(address)).length;
    lines.splice(end + 1, 0, `${indent}<!-- coverage: ${file.path} ${checked}/${file.checklistTotal} -->`);
    fixes.push('dopisany marker coverage (liczby przelicza złożenie)');
  }
  return { text: lines.join('\n'), fixes };
}

// An OK whose evidence names an item of ANOTHER instruction that a finding of the same part
// reports is the same defect seen by a second rule: the line becomes `NARUSZENIE` on that
// finding's lines and the address joins its `**Reguła:**` field - what the check's refusal asks
// for anyway. 31 of 44 refused part Writes of a 250-file run were that, each a rewrite of the
// whole part (2026-11-12). Two items of one instruction are two requirements: left to the check.
function foldDeferrals(text) {
  const lines = String(text).split('\n');
  const findings = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (render.reSeverity.test(t)) {
      current = { linia: null, regula: null };
      findings.push(current);
    } else if (current && /^- \*\*Linia:\*\*/.test(t)) current.linia = t.replace(/^- \*\*Linia:\*\*\s*/, '').trim();
    else if (current && /^- \*\*Reguła:\*\*/.test(t)) current.regula = i;
    else if (t.startsWith('<!--') || /^##\s/.test(t)) current = null;
  }
  const owner = new Map();
  for (const finding of findings) {
    if (finding.regula === null || !finding.linia) continue;
    for (const address of lines[finding.regula].match(new RegExp(reAddress.source, 'gi')) || []) {
      if (!owner.has(address.toLowerCase())) owner.set(address.toLowerCase(), finding);
    }
  }
  const fixes = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    if (render.reChecklistOpen.test(lines[i].trim())) { inBlock = true; continue; }
    if (inBlock && lines[i].includes('-->')) inBlock = false;
    if (!inBlock) continue;
    const m = lines[i].match(/^(\s*)\[(?:x|X)\]\s+([a-z0-9][a-z0-9-]*#\d+)\s*[—–-]\s*OK\s*\((.*)\)\s*$/i);
    if (!m) continue;
    const [, indent, address, evidence] = m;
    const id = address.split('#')[0].toLowerCase();
    const other = (evidence.match(new RegExp(reAddress.source, 'gi')) || []).find((a) => a.split('#')[0].toLowerCase() !== id && owner.has(a.toLowerCase()));
    if (!other) continue;
    const finding = owner.get(other.toLowerCase());
    if (!new RegExp(`(^|[^\\w-])${address.replace(/[-#]/g, '\\$&')}(?![\\d])`, 'i').test(lines[finding.regula])) {
      lines[finding.regula] = `${lines[finding.regula].replace(/\s+$/, '')}; ${address}`;
    }
    lines[i] = `${indent}[x] ${address} ta sama wada co ${other} — NARUSZENIE (${finding.linia})`;
    fixes.push(`${address}: OK odsyłające do ${other} zamienione na NARUSZENIE, adres dopisany do pola Reguła tego znaleziska`);
  }
  return { text: lines.join('\n'), fixes };
}

// The lines a list names, ranges opened: `L12, L20-22` and a `**Linia:**` value `12, 20-22` alike.
function linesNamed(value) {
  const out = new Set();
  for (const m of String(value || '').matchAll(/L?(\d+)(?:\s*[-–]\s*L?(\d+))?/g)) {
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let n = from; n <= to && n - from < 5000; n++) out.add(n);
  }
  return out;
}

// A `NARUSZENIE` no finding of the part names in its `**Reguła:**`, on lines exactly ONE finding
// of the part stands on: the same defect under a second item, its address left out of the field.
// The address joins it - what the refusal asks for. It was the most frequent problem of two runs, 49 times
// ("NARUSZENIE bez znaleziska"), each one costing three turns: the draft read, edited and moved
// (2026-11-30, 2026-12-02). Lines no finding stands on, or two do, stay with the check.
function bindViolations(text) {
  const lines = String(text).split('\n');
  const findings = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (render.reSeverity.test(t)) {
      current = { linia: null, regula: null };
      findings.push(current);
    } else if (current && /^- \*\*Linia:\*\*/.test(t)) current.linia = linesNamed(t.replace(/^- \*\*Linia:\*\*\s*/, ''));
    else if (current && /^- \*\*Reguła:\*\*/.test(t)) current.regula = i;
    else if (t.startsWith('<!--') || /^##\s/.test(t)) current = null;
  }
  const usable = findings.filter((finding) => finding.regula !== null && finding.linia && finding.linia.size > 0);
  const fixes = [];
  if (usable.length === 0) return { text, fixes };
  const cites = (finding, address) => new RegExp(`(^|[^\\w-])${address.replace(/[-#]/g, '\\$&')}(?![\\d])`, 'i').test(lines[finding.regula]);
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    if (render.reChecklistOpen.test(lines[i].trim())) { inBlock = true; continue; }
    if (inBlock && lines[i].includes('-->')) inBlock = false;
    if (!inBlock) continue;
    const m = lines[i].match(/^\s*\[(?:x|X)\]\s+([a-z0-9][a-z0-9-]*#\d+)(?![\d,#-])[^\n]*?[—–-]\s*NARUSZENIE\s*(\(.*)$/i);
    if (!m) continue;
    const address = m[1];
    if (findings.some((finding) => finding.regula !== null && cites(finding, address))) continue;
    const named = linesNamed(leadingList(m[2].trim()));
    if (named.size === 0) continue;
    const on = usable.filter((finding) => [...named].some((n) => finding.linia.has(n)));
    if (on.length !== 1) continue;
    lines[on[0].regula] = `${lines[on[0].regula].replace(/\s+$/, '')}; ${address}`;
    fixes.push(`${address}: NARUSZENIE na liniach jednego znaleziska - adres dopisany do jego pola Reguła`);
  }
  return { text: lines.join('\n'), fixes };
}

// One OK on a range of items, with lines or a file as its evidence, is refused: an item whose
// subject the file holds has a line of its own. When the evidence is narrow - a field, a call, a
// short block - the walker read one place for all of them, and the line is written out once per
// item with that evidence, which is what the refusal made it do by hand: about 55 of a month's
// 430 refusals (2026-11-12..12-11). Wide evidence, an absence and a NARUSZENIE stay as written.
function splitSharedOk(text) {
  const fixes = [];
  let inBlock = false;
  const out = [];
  for (const line of String(text).split('\n')) {
    if (render.reChecklistOpen.test(line.trim())) inBlock = true;
    else if (inBlock && line.includes('-->')) inBlock = false;
    const m = inBlock ? line.match(/^(\s*)\[(?:x|X)\]\s+([a-z0-9][a-z0-9-]*)#([\d,#\s-]*\d)([^\n]*?[—–-]\s*OK\s*)(\(.*\))\s*$/i) : null;
    const numbers = m ? render.expandItemSpec(m[3].replace(/\s+/g, '')) : null;
    if (!m || !numbers || numbers.length < 2) {
      out.push(line);
      continue;
    }
    const evidence = m[5];
    const inner = evidence.slice(1, -1).trim();
    const lead = leadingList(evidence);
    const covered = new Set();
    for (const [from, to] of citedSpans(lead)) for (let k = from; k <= to && k - from < 5000; k++) covered.add(k);
    const narrow = covered.size > 0 && covered.size <= Math.max(3, numbers.length * sharedOkLinesPerItem);
    if (!inner || isAbsence(inner) || reAddress.test(inner) || !narrow) {
      out.push(line);
      continue;
    }
    for (const k of numbers) out.push(`${m[1]}[x] ${m[2]}#${k}${m[4]}${evidence}`);
    fixes.push(`${m[2]}#${m[3]}: jedno OK na ${numbers.length} pozycji rozpisane na ${numbers.length} linii z tym samym dowodem ${evidence} - popraw linię pozycji, której te linie nie rozstrzygają`);
  }
  return { text: out.join('\n'), fixes };
}

// A line of the block for an item the file's plan does not name is dropped - the script closed
// that item, or it belongs to another kind of file - and so is the number of such an item in a
// range. A NARUSZENIE stays for the check: an item outside the plan that the walker saw broken
// is a question about the plan, not a line to lose.
// A failed gate (BRAMKA) answers every item of its instruction at once. A walker that wrote the
// gate for some items and OK for the rest, or left items of that instruction out, got "BRAMKA
// obok innych werdyktów" or "brak pozycji planu" and wrote the part again (the two most frequent
// refusals left in 0.39) - although the gate line itself was right. The gate line takes every
// plan item of the instruction and the lines beside it go. A NARUSZENIE or NIEZWERYFIKOWANE
// beside the gate is a question about the gate itself: nothing is touched, and the check asks it.
function closeGates(context, target, partPath, text) {
  const m = path.basename(partPath).match(rePartName);
  const file = (target.files || [])[(m ? Number(m[2]) : 0) - 1];
  const plan = file ? planItems(context, file) : null;
  if (!plan) return { text, fixes: [] };
  const lines = String(text).split('\n');
  const reItem = /^\s*\[(?: |x|X)\]\s+([a-z0-9][a-z0-9-]*)#([\d,#\s-]*\d)/i;
  const wordOf = (line) => (line.match(/\s[—–-]\s*(BRAMKA|NARUSZENIE|NIEZWERYFIKOWANE|OK)\b/) || [])[1] || '';
  const byId = new Map();
  let inBlock = false;
  lines.forEach((line, at) => {
    if (render.reChecklistOpen.test(line.trim())) inBlock = true;
    else if (inBlock && line.includes('-->')) inBlock = false;
    const item = inBlock ? line.match(reItem) : null;
    if (!item) return;
    if (!byId.has(item[1])) byId.set(item[1], []);
    byId.get(item[1]).push({ at, word: wordOf(line), numbers: render.expandItemSpec(item[2].replace(/\s+/g, '')) || [] });
  });
  const fixes = [];
  const gone = new Set();
  for (const [id, rows] of byId) {
    const gates = rows.filter((row) => row.word === 'BRAMKA');
    if (gates.length !== 1 || rows.some((row) => row.word !== 'BRAMKA' && row.word !== 'OK')) continue;
    const all = [...plan].filter((address) => address.startsWith(`${id}#`)).map((address) => Number(address.split('#')[1]));
    const gate = gates[0];
    if (!all.length || (rows.length === 1 && all.length === gate.numbers.length && all.every((k) => gate.numbers.includes(k)))) continue;
    lines[gate.at] = withNumbers(lines[gate.at], id, all);
    for (const row of rows) if (row !== gate) gone.add(row.at);
    fixes.push(`${id}: BRAMKA zamyka wszystkie pozycje instrukcji z planu pliku (${compact(all.map((k) => `${id}#${k}`))})${rows.length > 1 ? ` - usunięto ${rows.length - 1} linii z werdyktem OK obok niej` : ''}`);
  }
  return fixes.length ? { text: lines.filter((_, at) => !gone.has(at)).join('\n'), fixes } : { text, fixes: [] };
}

function dropUnplanned(context, target, partPath, text) {
  const m = path.basename(partPath).match(rePartName);
  const file = (target.files || [])[(m ? Number(m[2]) : 0) - 1];
  const plan = file ? planItems(context, file) : null;
  if (!plan) return { text, fixes: [] };
  const fixes = [];
  let inBlock = false;
  const out = [];
  for (const line of String(text).split('\n')) {
    if (render.reChecklistOpen.test(line.trim())) inBlock = true;
    else if (inBlock && line.includes('-->')) inBlock = false;
    const item = inBlock ? line.match(/^\s*\[(?: |x|X)\]\s+([a-z0-9][a-z0-9-]*)#([\d,#\s-]*\d)/i) : null;
    const numbers = item ? render.expandItemSpec(item[2].replace(/\s+/g, '')) : null;
    if (!item || !numbers || !numbers.length || /[—–-]\s*NARUSZENIE/.test(line)) {
      out.push(line);
      continue;
    }
    const id = item[1];
    const kept = numbers.filter((k) => plan.has(`${id}#${k}`));
    if (kept.length === numbers.length) {
      out.push(line);
      continue;
    }
    const gone = numbers.filter((k) => !kept.includes(k)).map((k) => `${id}#${k}`);
    fixes.push(`${compact(gone)}: pozycje spoza planu pliku usunięte z bloku`);
    if (kept.length) out.push(withNumbers(line, id, kept));
  }
  return { text: out.join('\n'), fixes };
}

// FIXED IDENTIFIERS: the sources a finding no checklist item covers names in its `**Reguła:**`
// (`<source> → <rule in a few words>`) - the universal points 3-5 and the project's CLAUDE.md. The
// page groups findings by it: one run's cross-file passes wrote `Regresja`, `Punkt 4`,
// `Punkt 4 (regresje)`, `Uniwersalne` and `Spójność stosu` for two kinds of defect (2026-11-12).
const ruleSources = [
  ['Spójność', /^(?:punkt\s*3\b|spójn|konsekwen|uniwersaln)/i],
  ['Regresja', /^(?:punkt\s*4\b|regres)/i],
  ['Czytelność', /^(?:punkt\s*5\b|czyteln)/i],
  ['CLAUDE.md', /^claude\.md/i],
];
function normalizeRuleSources(text) {
  const fixes = [];
  const lines = String(text).split('\n').map((line) => {
    const m = line.match(/^(\s*- \*\*Reguła:\*\*\s*)([^→\n]+?)(\s*→\s*.*)$/);
    if (!m || reAddress.test(m[2])) return line;
    const source = m[2].trim();
    const hit = ruleSources.find(([, re]) => re.test(source));
    if (!hit || hit[0] === source) return line;
    fixes.push(`Reguła "${source}" zapisana jako stałe źródło "${hit[0]}"`);
    return `${m[1]}${hit[0]}${m[3]}`;
  });
  return { text: lines.join('\n'), fixes };
}

// The findings of a part: per finding its `**Linia:**` value, its addresses, and the index of its
// `**Problem:**` line.
function partFindings(lines) {
  const out = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (render.reSeverity.test(t)) {
      current = { linia: '', addresses: [], problem: -1 };
      out.push(current);
    } else if (current && /^- \*\*Linia:\*\*/.test(t)) current.linia = t.replace(/^- \*\*Linia:\*\*\s*/, '').trim();
    else if (current && /^- \*\*Reguła:\*\*/.test(t)) current.addresses = (t.match(new RegExp(reAddress.source, 'gi')) || []).map((a) => a.toLowerCase());
    else if (current && /^- \*\*Problem:\*\*/.test(t)) current.problem = i;
    else if (t.startsWith('<!--') || /^##\s/.test(t)) current = null;
  }
  return out;
}

// One run's targets that review the same file with the same content - parts of a stack, one cut
// before its base was amended - report its defects twice: 25 of a seven-target run's 168 findings
// repeated a finding of an earlier target (2026-11-12). A later target's finding on the same lines
// under the same address of an identical file says so in its Problem, naming the earlier report,
// so that it is fixed once. Runs before the targets are assembled; returns the count.
const repeatNote = 'To samo znalezisko jest w raporcie';
function markRepeats(context) {
  const seen = new Map();
  let marked = 0;
  const read = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  for (const target of context.targets || []) {
    const files = target.files || [];
    for (let k = 1; k <= files.length; k++) {
      const file = files[k - 1];
      const content = file && file.contentPath ? read(file.contentPath) : null;
      const partPath = bundle.partPathOf(target.reportPath, k, files.length);
      const text = content === null ? null : read(partPath);
      if (text === null) continue;
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const lines = text.split(/\r?\n/);
      let changed = false;
      for (const finding of partFindings(lines)) {
        if (!finding.linia || finding.addresses.length === 0) continue;
        const key = `${file.path}\0${content}\0${finding.linia}\0${finding.addresses[0]}`;
        const earlier = seen.get(key);
        if (!earlier) {
          seen.set(key, target.branch || path.basename(target.reportPath));
          continue;
        }
        if (finding.problem < 0 || lines[finding.problem].includes(repeatNote)) continue;
        lines[finding.problem] = `${lines[finding.problem].replace(/\s+$/, '')} ${repeatNote} ${earlier} (ten sam plik, linie i reguła): poprawka jedna.`;
        changed = true;
        marked++;
      }
      if (changed) fs.writeFileSync(partPath, lines.join(eol));
    }
  }
  return marked;
}

// Resolves to what the hook prints and its exit code; any throw on the way means exit 0.
// A string refuses the call (exit 2); `{ context }` lets it through with a note for the model,
// and `{ context, updatedInput }` lets it through as the normalised Write (normalizePart).
function hookResult(input) {
  const tool = input && input.tool_name;
  const args = (input && input.tool_input) || {};
  if (tool === 'Bash') {
    return shellPartWrite(args.command || '', input.cwd) || shellReviewRead(args.command || '', input.cwd, input.session_id)
      || shellOtherRevision(args.command || '', input.cwd, input.session_id) || shellWalkerOnly(args.command || '', input.cwd, input);
  }
  const file = args.file_path;
  if ((tool !== 'Write' && tool !== 'Edit') || typeof file !== 'string' || !rePartName.test(path.basename(file))) return null;
  const found = findContextFor(file);
  if (!found) return null;
  let text;
  let fixes = [];
  if (tool === 'Write') {
    ({ text, fixes } = normalizePart(String(args.content === undefined || args.content === null ? '' : args.content)));
    const planned = dropUnplanned(found.context, found.target, file, text);
    const gated = closeGates(found.context, found.target, file, planned.text);
    const split = splitSharedOk(gated.text);
    fixes = [...fixes, ...planned.fixes, ...gated.fixes, ...split.fixes];
    const filled = fillPart(found.context, found.target, file, split.text, readFacts(found.target));
    const folded = foldDeferrals(filled.text);
    const bound = bindViolations(folded.text);
    const sourced = normalizeRuleSources(bound.text);
    text = sourced.text;
    fixes = [...fixes, ...filled.fixes, ...folded.fixes, ...bound.fixes, ...sourced.fixes];
  } else {
    // An Edit is checked as the file it would leave behind.
    const current = fs.readFileSync(file, 'utf8');
    if (typeof args.old_string !== 'string' || !current.includes(args.old_string)) return null;
    const replacement = String(args.new_string === undefined || args.new_string === null ? '' : args.new_string);
    text = args.replace_all ? current.split(args.old_string).join(replacement) : current.replace(args.old_string, () => replacement);
  }
  const facts = readFacts(found.target);
  const timing = [];
  const problems = checkPart(found.context, found.target, file, text, { sequential: true, root: input.cwd, facts, notes: timing });
  if (problems.length === 0) {
    const notes = [...timing, ...sameDefectNotes(partReport(text), rulesOf(facts))];
    if (fixes.length && tool === 'Write') {
      return {
        updatedInput: { ...args, content: text },
        context: [`check-part: ${path.basename(file)} zapisana po poprawce formy (nic do zrobienia):`, ...fixes.map((fix) => `- ${fix}`),
          ...(notes.length ? ['z uwagą:', ...notes.map((note) => `- ${note}`)] : [])].join('\n'),
      };
    }
    return notes.length ? { context: [`check-part: ${path.basename(file)} zapisana, z uwagą:`, ...notes.map((note) => `- ${note}`)].join('\n') } : null;
  }
  const draft = saveDraft(found.target, file, text);
  if (!draft) {
    return formatProblems(
      `Część ${path.basename(file)} NIE została zapisana: nie przeszła kontroli formatu (codeReview references/walk.md, Step 3 point 4). Popraw ją i zapisz całą jeszcze raz:`,
      problems,
    );
  }
  // Only an earlier part missing - one refused in the same response, most often: nothing in this
  // part is wrong, and the hook moves it in once the earlier one lands.
  if (problems.every((problem) => problem.startsWith(missingRefusal))) {
    return [
      `Część ${path.basename(file)} czeka w szkicu ${draft}: ${problems[0]}`,
      'Nie poprawiaj jej i nie zapisuj jeszcze raz: hook zapisze ją sam, gdy brakująca część wejdzie (po Edit jej szkicu albo jej Write). Napraw tylko odrzuconą wcześniejszą część.',
      '',
    ].join('\n');
  }
  return formatProblems(
    `Część ${path.basename(file)} NIE została zapisana: nie przeszła kontroli formatu (codeReview references/walk.md, Step 3 point 4; co teraz: ${bundle.skillDir}/references/refused-part.md):`,
    withDraftLines(problems, text),
    draftNotes(found.contextPath, draft, false),
  );
}

// A draft checked as the part it stands for - the same rules as the hook - and moved into place
// when it passes. The one-response gap is left out unless `timing` asks for it: a draft is moved
// by an Edit, a command or the landing of the part before it, never in the response that wrote the
// part before it - and a cascade of drafts lands in one go. A draft older than its part is stale -
// the part was written again since - and is removed.
// Resolves to `{ partName, state: 'promoted' | 'stale' | 'refused', problems }`.
function promoteDraft(found, draft, { timing = false, root } = {}) {
  const partName = path.basename(draft).replace(/\.draft\.md$/i, '.md');
  const partPath = path.join(path.dirname(found.target.reportPath), partName);
  let draftTime = null;
  let partTime = null;
  try {
    draftTime = fs.statSync(draft).mtimeMs;
    partTime = fs.statSync(partPath).mtimeMs;
  } catch {}
  if (draftTime !== null && partTime !== null && draftTime <= partTime) {
    fs.rmSync(draft, { force: true });
    return { partName, state: 'stale', problems: [] };
  }
  let text;
  try {
    text = fs.readFileSync(draft, 'utf8');
  } catch (err) {
    return { partName, state: 'refused', problems: [`nie można odczytać szkicu ${draft} (${(err && err.message) || err}).`] };
  }
  text = fillPart(found.context, found.target, partPath, normalizePart(text).text, readFacts(found.target)).text;
  const problems = checkPart(found.context, found.target, partPath, text, { sequential: true, timing, root });
  if (problems.length > 0) return { partName, state: 'refused', problems };
  fs.writeFileSync(partPath, text);
  fs.rmSync(draft, { force: true });
  return { partName, state: 'promoted', problems: [] };
}

// The other drafts of the target, in part order, each tried once more after one landed: a part
// refused only because an earlier one was missing passes now.
function promoteLater(found, options = {}) {
  const workDir = found.target.workDir || String(found.target.reportPath).replace(/\.md$/i, '.work');
  let names = [];
  try {
    names = fs.readdirSync(workDir).filter((name) => /\.part\d+\.draft\.md$/i.test(name)).sort();
  } catch {}
  const results = [];
  for (const name of names) {
    const result = promoteDraft(found, path.join(workDir, name), options);
    results.push(result);
  }
  return results.filter((result) => result.state !== 'refused');
}

// `--promote=<draft>`: promoteDraft from the command line. Exit 1 keeps the draft for another Edit.
function promote(args) {
  const draft = path.resolve(args.promote);
  const partName = path.basename(draft).replace(/\.draft\.md$/i, '.md');
  try {
    fs.accessSync(draft, fs.constants.R_OK);
  } catch (err) {
    // Gone because its part landed: an Edit's hook moved it in, the landing of the part before it
    // did, or the part was written whole again and the draft removed as stale. Nothing is left to do
    // - the ENOENT this used to print sent a walker looking for a part that was there (2026-10-30).
    const partPath = path.join(path.dirname(path.dirname(draft)), partName);
    if (rePartName.test(partName) && fs.existsSync(partPath)) {
      process.stdout.write(`check-part: ${partName} jest już zapisana (szkic przeniesiony albo usunięty jako nieaktualny) - nic do zrobienia.\n`);
      return 0;
    }
    process.stderr.write(`Nie można odczytać szkicu ${draft} (${(err && err.message) || err}).\n`);
    return 1;
  }
  if (!rePartName.test(partName) || partName === path.basename(draft)) {
    process.stderr.write(`${draft} nie jest szkicem części (<stem>.partNN.draft.md).\n`);
    return 1;
  }
  // The draft lies in the target's work folder, `<stem>.work`, next to the report `<stem>.md`.
  const reportPath = path.join(path.dirname(path.dirname(draft)), path.basename(path.dirname(draft)).replace(/\.work$/i, '.md'));
  let found = null;
  if (args.context) {
    let context;
    try {
      context = JSON.parse(fs.readFileSync(args.context, 'utf8'));
    } catch (err) {
      process.stderr.write(`Nie można odczytać kontekstu ${args.context} (${(err && err.message) || err}).\n`);
      return 1;
    }
    const target = (context.targets || []).find((t) => t && t.reportPath && samePath(path.dirname(draftPathOf(t, partName)), path.dirname(draft)));
    if (target) found = { context, target, contextPath: args.context };
  } else {
    found = findContextFor(path.join(path.dirname(reportPath), partName));
  }
  if (!found) {
    process.stderr.write(`Żaden cel kontekstu nie ma folderu roboczego ${path.dirname(draft)}.\n`);
    return 1;
  }
  const result = promoteDraft(found, draft);
  if (result.state === 'refused') {
    process.stderr.write(formatProblems(
      `Szkic ${path.basename(draft)} NIE został przeniesiony do ${partName}: nie przeszedł kontroli formatu (codeReview references/walk.md, Step 3 point 4):`,
      withDraftLines(result.problems, fs.readFileSync(draft, 'utf8')),
      draftNotes(found.contextPath, draft, result.problems.every((problem) => problem.includes(timingRefusal))),
    ));
    return 1;
  }
  process.stdout.write(result.state === 'stale'
    ? `check-part: ${partName} zapisano po tym szkicu - szkic był nieaktualny i został usunięty.\n`
    : `check-part: ${partName} zapisana ze szkicu.\n`);
  for (const later of promoteLater(found)) {
    if (later.state === 'promoted') process.stdout.write(`check-part: ${later.partName} zapisana ze szkicu.\n`);
  }
  return 0;
}

// The renderer's arguments for a target: the snippet under every finding reads the revision the
// review read (`--mode`/`--branch`/`--base`), and an `--only-md` target renders nothing.
function renderArgsOf(target, project) {
  const args = target.htmlReportPath
    ? [`--report=${target.reportPath}`, `--project=${project}`, `--mode=${target.kind}`, `--branch=${target.branch}`,
      ...(target.baseBranch ? [`--base=${target.baseBranch}`] : [])]
    : [`--report=${target.reportPath}`, '--only-md'];
  if (target.withChecklist) args.push('--with-checklist');
  if (target.light) args.push('--light');
  if (target.htmlReportPath && target.stackPath && fs.existsSync(target.stackPath)) args.push(`--stack=${target.stackPath}`);
  return args;
}

// Everything after a passed check, in one process so no step can be left out: the parts are
// appended to the report (which already holds the header) in part order, the parts, the import
// ledger and the work folder removed, and the renderer run. Exit code: the renderer's.
function finishAssembly(context, target) {
  const reportPath = target.reportPath;
  const dir = path.dirname(reportPath);
  const stem = path.basename(reportPath).replace(/\.md$/i, '');
  // One zero-padded width for every part of a target, so the order of the names is the order of the parts.
  const parts = fs.readdirSync(dir).filter((name) => name.startsWith(`${stem}.part`) && rePartName.test(name)).sort();
  for (const part of parts) fs.appendFileSync(reportPath, fs.readFileSync(path.join(dir, part), 'utf8'));
  for (const part of parts) fs.rmSync(path.join(dir, part), { force: true });
  if (target.importLedger) fs.rmSync(target.importLedger, { force: true });
  if (target.workDir) fs.rmSync(target.workDir, { recursive: true, force: true });
  // The reviewed revision exported for the walkers' searches - never a staged or folder
  // review's `snapshotDir`, which is the project itself.
  if (target.snapshotOwned && target.snapshotDir) fs.rmSync(target.snapshotDir, { recursive: true, force: true });
  const rendered = spawnSync(process.execPath, [path.join(__dirname, 'render-report.cjs'), ...renderArgsOf(target, context.project)], { encoding: 'utf8' });
  if (target.stackPath) fs.rmSync(target.stackPath, { force: true });
  process.stdout.write(rendered.stdout || '');
  process.stderr.write(rendered.stderr || '');
  return rendered.status === null ? 1 : rendered.status;
}

// The finding blocks of a part, as line indexes into `lines`: from a severity lead line to the line
// before the next lead, `##` heading, comment or blank line. Each with its section's path, its
// fields by name and the addresses its Reguła names.
function findingBlocks(lines) {
  const byEmoji = new Map(render.severities.map((severity) => [severity.emoji, severity.key]));
  const blocks = [];
  let section = '';
  let current = null;
  let comment = false;
  const close = (end) => {
    if (current) {
      current.end = end;
      blocks.push(current);
    }
    current = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (line.startsWith('<!--')) {
      close(i);
      comment = !line.includes('-->');
      continue;
    }
    if (/^##\s/.test(line)) {
      close(i);
      section = line.replace(/^##\s+/, '').trim();
      continue;
    }
    const severity = line.match(render.reSeverity);
    if (severity) {
      close(i);
      current = { start: i, section, severity: byEmoji.get(severity[1]), fields: {} };
      continue;
    }
    if (!current) continue;
    if (!line) {
      close(i);
      continue;
    }
    const field = line.match(/^-\s+\*\*([^*]+):\*\*\s?(.*)$/);
    if (field) current.fields[field[1]] = { index: i, value: field[2] };
  }
  close(lines.length);
  for (const block of blocks) {
    block.addresses = ((block.fields['Reguła'] || {}).value || '').split(';').map((s) => s.trim()).filter((s) => /^[a-z0-9][a-z0-9-]*#\d+$/.test(s));
    block.lines = (block.fields.Linia || {}).value || '';
  }
  return blocks;
}

// The names a finding is about: the identifiers in its backticks.
const commonNames = new Set(['async', 'signal', 'tosignal', 'readonly', 'computed', 'input', 'output', 'this', 'pipe', 'subscribe', 'observable', 'string', 'number', 'boolean', 'true', 'false', 'null', 'undefined']);
function namesOf(block, lines) {
  const text = Object.values(block.fields).map((field) => lines[field.index]).join(' ');
  const names = new Set();
  for (const quoted of text.match(/`[^`]+`/g) || []) {
    for (const word of quoted.match(/[A-Za-z_$][\w$]{2,}/g) || []) {
      const name = word.replace(/^_+|\$+$/g, '').toLowerCase();
      if (name.length >= 3 && !commonNames.has(name)) names.add(name);
    }
  }
  return names;
}

const higher = (a, b) => ((rulebook.severityRank[a] || 0) >= (rulebook.severityRank[b] || 0) ? a : b);
function setSeverity(lines, block, level) {
  const severity = render.severities.find((s) => s.key === level);
  if (!severity || level === block.severity) return;
  lines[block.start] = `${lines[block.start].match(/^\s*(?:-\s+)?/)[0]}${severity.emoji} **${severity.label}**`;
}

// Removes a finding block, the blank line after it, and its section heading once the section of
// that part holds no finding.
function dropBlock(lines, block, blocks) {
  let end = block.end;
  if (end < lines.length && !lines[end].trim()) end++;
  for (let i = block.start; i < end; i++) lines[i] = null;
  const left = blocks.some((other) => other !== block && !other.dropped && other.section === block.section);
  block.dropped = true;
  if (left) return;
  for (let i = block.start - 1; i >= 0; i--) {
    if (lines[i] === null || !lines[i].trim()) continue;
    if (/^##\s/.test(lines[i].trim()) && lines[i].trim().replace(/^##\s+/, '') === block.section) {
      lines[i] = null;
      if (i + 1 < lines.length && lines[i + 1] !== null && !lines[i + 1].trim()) lines[i + 1] = null;
    }
    break;
  }
}

// One defect reported twice, put back together once every part passed:
// - two findings of one file on the same lines under the two sides of a `sameAs` pair - one
//   requirement written into two instructions, so one finding naming both;
// - a template's finding and its class's finding under items the rulebook names `companion`
//   (an `async` pipe in the template and the facade stream the class hands it), about the same
//   names - the class's fix removes both, so the template's folds into it. A stacked run reported
//   two such pairs as four findings (2026-10-30).
// Returns how many findings were folded into another.
function foldFindings(target, facts) {
  const { sameAs, companion } = rulesOf(facts);
  const files = target.files || [];
  const width = Math.max(2, String(files.length + 2).length);
  const stem = String(target.reportPath).replace(/\.md$/i, '');
  const parts = [];
  for (let k = 1; k <= files.length + 1; k++) {
    const file = `${stem}.part${pad(k, width)}.md`;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    parts.push({ file, eol, text, lines, blocks: findingBlocks(lines) });
  }
  let folded = 0;
  const merge = (into, part, from, fromPart, note) => {
    const rule = into.fields['Reguła'];
    const extra = from.addresses.filter((address) => !into.addresses.includes(address));
    if (rule && extra.length) part.lines[rule.index] = `${part.lines[rule.index]}; ${extra.join('; ')}`;
    if (note && into.fields.Problem) part.lines[into.fields.Problem.index] = `${part.lines[into.fields.Problem.index]} ${note}`;
    setSeverity(part.lines, into, higher(into.severity, from.severity));
    dropBlock(fromPart.lines, from, fromPart.blocks);
    folded++;
  };
  for (const part of parts) {
    for (const a of part.blocks) {
      for (const b of part.blocks) {
        if (a === b || a.dropped || b.dropped || a.section !== b.section || a.start > b.start) continue;
        const sa = lineSet(a.lines);
        const sb = lineSet(b.lines);
        if (sa.size === 0 || sa.size !== sb.size || ![...sa].every((k) => sb.has(k))) continue;
        if (a.addresses.some((x) => (sameAs[x] || []).some((y) => b.addresses.includes(y)))) merge(a, part, b, part, null);
      }
    }
  }
  const sections = parts.flatMap((part) => part.blocks.map((block) => ({ part, block })));
  for (const { part: fromPart, block: from } of sections) {
    if (from.dropped || !/\.html?$/i.test(from.section)) continue;
    const wanted = new Set(from.addresses.flatMap((address) => companion[address] || []));
    if (wanted.size === 0) continue;
    const classPath = from.section.replace(/\.html?$/i, '.ts');
    const names = namesOf(from, fromPart.lines);
    const host = sections.find(({ part, block }) => !block.dropped && block.section === classPath
      && block.addresses.some((address) => wanted.has(address)) && [...namesOf(block, part.lines)].some((name) => names.has(name)));
    if (!host) continue;
    const note = `Ta sama przyczyna w szablonie \`${from.section}\` (linie ${from.lines}): poprawka w klasie usuwa oba miejsca.`;
    const locations = host.block.fields['PR Locations'];
    const templateName = path.posix.basename(from.section);
    if (locations && !host.part.lines[locations.index].includes(templateName)) host.part.lines[locations.index] = `${host.part.lines[locations.index]}, \`${from.section}\``;
    merge(host.block, host.part, from, fromPart, note);
  }
  for (const part of parts) {
    const next = part.lines.filter((line) => line !== null).join(part.eol);
    if (next !== part.text) fs.writeFileSync(part.file, next);
  }
  return folded;
}

// FIXED IDENTIFIERS: what `--gaps` prints first, and the replies of the agent that closes them.
const gapsReplies = bundle.gapsReplies;

// The items the file parts on disk left open for a file outside the review (`poza recenzją:`) that
// the reviewed revision holds - readable, so an agent of its own can still give them a verdict
// before the cross-file pass. 26 of the open items of a 174-file run named one shared component
// that every walker could have opened (2026-11-02). A prepared verdict, an item open for a tool or
// for the running application stays as it is: no reading answers those.
function gapsOf(context, target, readPart) {
  const facts = readFacts(target);
  const { prepared } = rulesOf(facts);
  const snapshot = target.snapshotDir && fs.existsSync(target.snapshotDir) ? target.snapshotDir : null;
  const root = context.project || process.cwd();
  const n = (target.files || []).length;
  const out = [];
  for (let k = 1; k <= n; k++) {
    const text = readPart(k);
    if (text === null) continue;
    const file = target.files[k - 1];
    const finder = pathFinder(context, file, root, facts && facts.factRoot, snapshot);
    const open = [];
    for (const line of scanPart(text).lines) {
      const verdict = verdictOfLine(line);
      if (!verdict || verdict.word !== 'NIEZWERYFIKOWANE' || !line.numbers) continue;
      const addresses = line.numbers.map((number) => `${line.id}#${number}`).filter((address) => !prepared[address]);
      const reason = verdict.after.replace(/^:\s*/, '').trim();
      if (!addresses.length || !reason.toLowerCase().startsWith(unverifiedReasons[1])) continue;
      const found = finder.outside(leadingPath(reason.slice(unverifiedReasons[1].length)));
      if (!found || found.reviewed) continue;
      const where = [snapshot, root].filter(Boolean).map((base) => path.join(base, found.path)).find((p) => fs.existsSync(p));
      if (where) open.push({ addresses, outside: found.path, read: where.replace(/\\/g, '/'), line: line.raw || '' });
    }
    if (open.length) out.push({ number: k, file, partPath: bundle.partPathOf(target.reportPath, k, n), open });
  }
  return out;
}

function printGaps(context, target) {
  const n = (target.files || []).length;
  const gaps = gapsOf(context, target, (k) => {
    try {
      return fs.readFileSync(bundle.partPathOf(target.reportPath, k, n), 'utf8');
    } catch {
      return null;
    }
  });
  if (gaps.length === 0) {
    process.stdout.write(`${gapsReplies.none}\n`);
    return 0;
  }
  const out = [`GAPS ${gaps.reduce((sum, g) => sum + g.open.reduce((s, o) => s + o.addresses.length, 0), 0)} pozycji w ${gaps.length} częściach`];
  for (const gap of gaps) {
    out.push('', `## ${gap.file.path}`, `- część: ${gap.partPath}`, `- paczka: ${gap.file.bundlePath || '-'}`, `- treść: ${gap.file.contentPath || '-'}`);
    for (const open of gap.open) out.push(`- ${open.addresses.join(', ')}: poza recenzją ${open.outside} - czytaj ${open.read}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

function assemble(argv) {
  const args = {};
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=(.*)$/);
    if (m && (m[1] === 'context' || m[1] === 'report' || m[1] === 'promote')) args[m[1]] = m[2];
    else if (arg === '--assemble') args.assemble = true;
    else if (arg === '--gaps') args.gaps = true;
    else if (arg === '--assemble-all') args.all = true;
    else {
      process.stderr.write(`Nieznany argument: ${arg} (oczekiwano --context=<contextPath> --report=<reportPath> [--assemble], --context=<contextPath> --assemble-all albo --promote=<szkic>).\n`);
      return 1;
    }
  }
  if (args.promote) return promote(args);
  if (args.all) return assembleAll(args.context);
  // The gaps of a target need only its report: the context is the one named next to it.
  if (args.gaps && args.report && !args.context) {
    const found = findContextFor(String(args.report).replace(/\.md$/i, '.part01.md'));
    if (!found) {
      process.stderr.write(`Brak kontekstu dla raportu ${args.report}.\n`);
      return 1;
    }
    return printGaps(found.context, found.target);
  }
  if (!args.context || !args.report) {
    process.stderr.write('Brak --context=<contextPath> albo --report=<reportPath>.\n');
    return 1;
  }
  let context;
  try {
    context = JSON.parse(fs.readFileSync(args.context, 'utf8'));
  } catch (err) {
    process.stderr.write(`Nie można odczytać kontekstu ${args.context} (${(err && err.message) || err}).\n`);
    return 1;
  }
  const target = (context.targets || []).find((t) => t && t.reportPath && samePath(t.reportPath, args.report));
  if (!target) {
    process.stderr.write(`Kontekst ${args.context} nie ma celu z reportPath ${args.report}.\n`);
    return 1;
  }
  if (args.gaps) return printGaps(context, target);
  if (args.assemble &&!fs.existsSync(target.workDir || '') && !fs.readdirSync(path.dirname(target.reportPath)).some((name) => rePartName.test(name))) {
    process.stdout.write(`check-part: raport ${path.basename(args.report)} jest już złożony - nie ma czego składać.\n`);
    return 0;
  }
  const problems = checkAssembly(context, target);
  if (problems.length > 0) {
    process.stderr.write(formatProblems(
      `Części raportu ${args.report} nie przeszły kontroli - raport NIE został złożony, części zostają na dysku. Popraw wskazane części (Edit wskazanych miejsc; brakującą część zapisz przez Write) i uruchom złożenie jeszcze raz:`,
      problems,
    ));
    return 1;
  }
  const rewritten = rewriteCoverage(target);
  const where = `${rewritten} ${rewritten === 1 ? 'części' : 'częściach'}`;
  process.stdout.write(`check-part: części raportu ${path.basename(args.report)} są kompletne i poprawne${rewritten ? ` (markery coverage przeliczone w ${where})` : ''}.\n`);
  const facts = readFacts(target);
  const severities = rewriteSeverities(target, facts);
  if (severities) process.stdout.write(`check-part: ważność stała z rulebooka ustawiona w ${severities} ${severities === 1 ? 'znalezisku' : 'znaleziskach'}.\n`);
  const folded = foldFindings(target, facts);
  if (folded) process.stdout.write(`check-part: scalono ${folded} ${folded === 1 ? 'znalezisko' : 'znaleziska'} z drugim zgłoszeniem tej samej wady (ta sama wada na tych samych liniach albo szablon i jego klasa).\n`);
  const coverage = coverageLine(target, facts);
  if (coverage) process.stdout.write(`${coverage}\n`);
  return args.assemble ? finishAssembly(context, target) : 0;
}

// Every target of a run assembled in turn - each by its own `--assemble`, in a child process, so
// one that fails leaves its parts and the next one still runs - and, once all of them are, the
// run's terminal summary (references/assembly.md Step 5) between its two FIXED IDENTIFIER lines,
// to print as it is: what the renderer and the coverage line said, the base of each target, the
// warnings of Step 1. Written by hand, the summary of a five-target run dropped two warnings
// (2026-10-30). Exit 1 while any target is not assembled.
const summaryStart = '=== PODSUMOWANIE (Step 5) ===';
const summaryEnd = '=== KONIEC PODSUMOWANIA ===';
// FIXED IDENTIFIER: the file in a report's folder that keeps what its assembly printed.
const assemblyOutputName = '.assembly-output.json';
function assembleAll(contextPath) {
  let context;
  try {
    context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  } catch (err) {
    process.stderr.write(`Nie można odczytać kontekstu ${contextPath} (${(err && err.message) || err}).\n`);
    return 1;
  }
  const results = [];
  let repeats = 0;
  try {
    repeats = markRepeats(context);
  } catch {}
  for (const target of context.targets || []) {
    const run = spawnSync(process.execPath, [__filename, `--context=${contextPath}`, `--report=${target.reportPath}`, '--assemble'], { encoding: 'utf8' });
    const result = { target, status: run.status === null ? 1 : run.status, stdout: run.stdout || '', stderr: run.stderr || '' };
    results.push(result);
    // A target that assembled says everything in the summary below: its own lines, printed here
    // too, doubled the output of a seven-target run, and the harness cut the summary that followed
    // (2026-11-16). Only a target that failed prints what its assembly said.
    if (result.status !== 0) {
      process.stdout.write(`--- ${target.branch || path.basename(target.reportPath)} ---\n${result.stdout}`);
      if (result.stderr) process.stderr.write(`--- ${target.branch || path.basename(target.reportPath)} ---\n${result.stderr}`);
      continue;
    }
    // What the assembly printed is kept next to the report: a second call finds the target already
    // assembled, and its summary still carries the counts of the first.
    const kept = path.join(path.dirname(target.reportPath), assemblyOutputName);
    if (/jest już złożony/.test(result.stdout)) {
      try {
        const saved = JSON.parse(fs.readFileSync(kept, 'utf8'));
        result.stdout = String(saved.stdout || '');
        result.stderr = String(saved.stderr || '');
      } catch {}
    } else {
      try {
        fs.writeFileSync(kept, JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
      } catch {}
    }
  }
  const failed = results.filter((result) => result.status !== 0);
  if (failed.length > 0) {
    process.stderr.write(`Nie złożono: ${failed.map((result) => result.target.branch || result.target.reportPath).join(', ')} - popraw części, które wskazano wyżej, i uruchom to polecenie jeszcze raz (złożone cele pomija).\n`);
    return 1;
  }
  const index = writeRunIndex(results);
  const summary = runSummary(context, results, repeats, { index });
  process.stdout.write(`${summary}\n`);
  // The same text in a file, named after the block: an output filter between this script and the
  // conversation dropped lines of the block more than once (a run's final message then missed a
  // branch's report), and running the command again loses the counts of the first run.
  try {
    const kept = contextPath.replace(/\.json$/i, '.summary.md');
    fs.writeFileSync(kept, `${summary}\n`);
    process.stdout.write(`${summaryFileLine} ${kept.replace(/\\/g, '/')}\n`);
  } catch {}
  return 0;
}

// FIXED IDENTIFIER: the line after the summary block that names the file holding the same text.
const summaryFileLine = 'SUMMARY_FILE';
const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// One page linking every report of a run of several targets, in the run's folder: seven reports
// of one run were seven paths to open one by one. Null for one target, for Markdown-only reports
// and when the reports do not share a run folder.
function writeRunIndex(results) {
  const rows = results.map(({ target, stdout }) => ({
    branch: target.branch || path.basename(target.reportPath),
    html: target.htmlReportPath && fs.existsSync(target.htmlReportPath) ? target.htmlReportPath : null,
    severity: (String(stdout || '').match(/^severity: (.*)$/m) || [])[1] || '',
  }));
  if (rows.length < 2 || rows.some((row) => !row.html)) return null;
  const runDir = path.dirname(path.dirname(rows[0].html));
  if (rows.some((row) => path.dirname(path.dirname(row.html)) !== runDir)) return null;
  const items = rows.map((row) => `<li><a href="${escapeHtml(path.relative(runDir, row.html).replace(/\\/g, '/'))}">${escapeHtml(row.branch)}</a>${row.severity ? ` <small>${escapeHtml(row.severity)}</small>` : ''}</li>`);
  const html = `<!doctype html>\n<html lang="pl"><head><meta charset="utf-8"><title>Code Review - ${escapeHtml(path.basename(runDir))}</title>\n<style>body{font:15px/1.6 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem}small{color:#666;margin-left:.5rem}</style></head>\n<body><h1>Code Review - ${escapeHtml(path.basename(runDir))}</h1>\n<ol>\n${items.join('\n')}\n</ol></body></html>\n`;
  const file = path.join(runDir, 'index.html');
  try {
    fs.writeFileSync(file, html);
    return file;
  } catch {
    return null;
  }
}

const baseSources = { pr: (target) => `PR #${target.prNumber}`, fork: () => 'gałąź, z której wyszła', candidate: () => 'domyślna gałąź (main/master/develop/dev)' };

// The Step 5 summary, in Polish, from what each assembly printed - never from the report: a
// report without --with-checklist keeps no coverage marker.
function runSummary(context, results, repeats = 0, { index = null } = {}) {
  const out = [summaryStart];
  if (index) out.push(`Wszystkie raporty przebiegu: ${index.replace(/\\/g, '/')}`);
  if (repeats > 0) out.push(`Powtórzone znaleziska: ${repeats} znalezisk(o) późniejszego celu powtarza znalezisko wcześniejszego (ten sam plik, linie i reguła) - ich Problem wskazuje raport, w którym zgłoszono je pierwszy raz.`);
  for (const { target, stdout, stderr } of results) {
    const already = /jest już złożony/.test(stdout);
    const report = target.htmlReportPath && fs.existsSync(target.htmlReportPath) ? target.htmlReportPath : target.reportPath;
    out.push(`${target.branch || path.basename(target.reportPath)}: ${report}`);
    if (target.baseBranch) out.push(`- baza: ${target.baseBranch} (${(baseSources[target.baseSource] || (() => target.baseSource || 'nieznane'))(target)})`);
    const severity = stdout.match(/^severity: .*$/m);
    out.push(`- ${severity ? severity[0] : already ? 'raport był już złożony - liczby znalezisk w jego wcześniejszym podsumowaniu' : 'severity: (renderer nie podał)'}`);
    const stack = stdout.match(/^stos: .*$/m);
    if (stack) out.push(`- ${stack[0]}`);
    const coverage = stdout.match(/^check-part: pliki z pełnym przejściem checklisty: .*$/m);
    if (coverage) out.push(`- pokrycie: ${coverage[0].replace(/^check-part: /, '')}`);
    for (const line of stdout.split(/\r?\n/).filter((l) => /^check-part: (ważność stała|scalono)/.test(l))) out.push(`- ${line.replace(/^check-part: /, '')}`);
    for (const line of stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) out.push(`- ostrzeżenie renderera: ${line}`);
    // Files the review never opened (binary, generated, lock files): the report's header lists
    // them, and a summary without their count read as a review of the whole diff (2026-11-16).
    const skipped = Array.isArray(target.skipped) ? target.skipped.length : Number(target.skipped) || 0;
    if (skipped > 0) out.push(`- pominięte pliki (poza przeglądem, lista w nagłówku raportu): ${skipped}`);
    if (target.light) out.push('- --light: checklisty bez pozycji ważności low, raport bez znalezisk Low (strona bez fragmentów kodu) - krótki raport nie znaczy czysty.');
    if (target.unchangedSinceLastReview) {
      const count = Array.isArray(target.unchangedSinceLastReview) ? target.unchangedSinceLastReview.length : target.unchangedSinceLastReview;
      out.push(`- --since-last: pominięto ${count} niezmienionych plików; poprzedni raport: ${target.previousReportPath || 'nieznany'} - raport obejmuje tylko to, co się zmieniło.`);
    }
    if (target.resume) out.push(`- wznowiony przebieg z ${target.resume.from}; przejęte pliki: ${(target.resume.doneFiles || []).length}.`);
  }
  const warnings = foldWarnings(context.runWarnings || []);
  if (warnings.length) out.push('Ostrzeżenia kontekstu (Step 1):', ...warnings.map((warning) => `- ${warning}`));
  out.push(summaryEnd);
  return out.join('\n');
}

// A warning every target of a run gets word for word is one line naming them all: a seven-target
// run printed the same sentence seven times (2026-11-12).
function foldWarnings(warnings) {
  const groups = new Map();
  for (const warning of warnings) {
    const m = String(warning).match(/^\[([^\]]+)\] ([\s\S]*)$/);
    const key = m ? m[2] : `\0${warning}`;
    if (!groups.has(key)) groups.set(key, { text: m ? m[2] : String(warning), names: [] });
    if (m) groups.get(key).names.push(m[1]);
  }
  return [...groups.values()].map((g) => (g.names.length > 0 ? `[${g.names.join(', ')}] ${g.text}` : g.text));
}

module.exports = {
  writeRunIndex, summaryFileLine, closeGates, foldWarnings, foldExplanations, foldDeferrals, bindViolations, splitSharedOk, dropUnplanned, sedAsRead, markRepeats, normalizeRuleSources, ruleSources, renderArgsOf, withDraftLines, findingBlocks, foldFindings, assembleAll, runSummary, summaryStart, summaryEnd, assemblyOutputName,
  checkPart, checkAssembly, findContextFor, hookResult, normalizePart, fillPart, checkQuestions, windowOf, scanPart, planItems, compact,
  rewriteCoverage, rewriteSeverities, coverageLine, draftPathOf, shellReviewRead, shellOtherRevision, shellWalkerOnly, beyondHint, pathFinder, gapsOf, gapsReplies, shellWrites, expandWord,
  promoteDraft, promoteLater, reportedState, readFacts, sameBatch, formatProblems, rePartName, noSpecConflicts,
  sameDefectNotes, partReport,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.length > 0) {
    process.exit(assemble(argv));
  } else {
    readStdin(5000)
      .then((raw) => hookResult(JSON.parse(raw)))
      .then((message) => {
        if (!message) process.exit(0);
        if (typeof message === 'object') {
          const output = { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: message.context } };
          // A Write whose only faults were formal goes through as the corrected text.
          if (message.updatedInput) {
            Object.assign(output.hookSpecificOutput, { permissionDecision: 'allow', updatedInput: message.updatedInput });
          }
          process.stdout.write(JSON.stringify(output), () => process.exit(0));
          return;
        }
        process.stderr.write(message, () => process.exit(2));
      })
      .catch(() => process.exit(0));
  }
}
