'use strict';

// What the reviewer reads next to each file in Step 3 - the file's bundle: the items its plan
// walks, with the repository facts and probe hits bound to the item they concern, the
// consumers of its exports and the duplication candidates on it. One Read per file, next to
// the file itself, replaces the whole rulebook read up front and a lookup per question, and a
// line the verdict must answer stands under the item that answers it. `facts.json` holds the
// same bindings for check-part.cjs, which refuses a verdict that ignores them.
// Pure functions: review-context.cjs gathers the input (repo-facts.cjs, the rulebook, jscpd).

const path = require('node:path');
const repoFacts = require('./repo-facts.cjs');
const rulebook = require('./rulebook.cjs');
const render = require('./render-report.cjs');

// FIXED IDENTIFIERS. The line prefixes are what SKILL.md tells the reviewer to answer: a
// translated `FAKT` or `SONDA` is a line the reviewer no longer reads as binding. The file
// names and the facts.json fields (`files`, `items`, `strong`, `hints`, `probes`,
// `secondQuestion`, `answer`, `info`, `factRoot`, `partial`, `rules`) are what check-part.cjs reads:
// renamed, a binding is silently not enforced.
const linePrefix = { strong: 'FAKT', hint: 'WSKAZÓWKA', probe: 'SONDA', second: 'drugie pytanie:', answer: 'odpowiedź skryptu:' };
// What the plan says of an item beyond its text: the severity its finding carries, the item of
// another instruction that states the same requirement, the verdict no review can do better than,
// what its OK cites, and the items its OK may name because it hands them part of its subject.
const itemPrefix = { severity: 'ważność stała:', sameAs: 'ta sama wada:', prepared: 'gotowy werdykt:', evidence: 'dowód OK:', handoff: 'przekazuje:' };
// FIXED IDENTIFIER: the evidence of the OK line the part check writes for an item the script closed
// (rulebook.cjs subjectAbsent) - `brak wystąpień` for the check, the rest for the reader.
const closedEvidence = 'brak wystąpień - zamknięte przez skrypt';
// The same for an item whose subject only the lines the diff left alone hold (bindFile).
const closedUntouchedEvidence = 'brak wystąpień w zmienionych liniach - zamknięte przez skrypt';
// FIXED IDENTIFIERS: an item a static check settled with no hit in the change (static.md) - the
// check accepts `statyczna: czysto` wherever it accepts `brak wystąpień`; `STATYCZNA` is the line
// prefix of a `decides` hit, a tool's verdict the walker cannot overrule.
const staticClean = 'statyczna: czysto';
const closedStaticEvidence = `${staticClean} - zamknięte przez skrypt`;
// A partial item whose every applicable `decides` entry ran clean prints only the rest of its text
// (static-map.json `rest`); its clean line then ends with this note.
const staticRestNote = 'powyżej tylko reszta reguły';
const staticPrefix = 'STATYCZNA';
// Static lines printed under one item; the rest is a count.
const staticLineCap = 8;
const factsFileName = 'facts.json';
const crossBundleName = 'cross-file.bundle.md';
const notesFileName = 'rulebook-notes.md';
const factsVersion = 1;
// The cross bundle's section review-hooks.cjs rewrites before every Read of it: what the file
// parts on disk already report, and the items they left open in `unverifiedMinFiles` files.
const reportedStart = '<!-- reported:start -->';
const reportedEnd = '<!-- reported:end -->';
const unverifiedMinFiles = 3;
// The instructions the cross-file pass reports under (SKILL.md Step 3), with the items it
// walks when not all of them: accessibility#22 is the consistency of repeated views.
const crossInstructions = [['code-quality', null], ['architecture', null], ['general', null], ['accessibility', [22]]];
// Consecutive light files are walked in one response (references/walk.md Step 3 point 4): a turn re-sends
// the whole conversation, which for a ten-line barrel costs more than its walk. A file over
// either `file*` limit keeps a response of its own, and a batch stops at any of the others.
// `chars` weighs what the batch's Reads bring - bundles, contents, diffs - since a small file's
// bundle is most of it: 48k is the largest batch the measured 3-file runs walked at full recall.
// Three files at most: in the 2026-10-22 run every missed entry sat in a batch (singles 264
// entries, 0 missed; batches of 2-3 96.5%, of 4-5 91.8%).
const batchLimits = { fileLines: 60, fileItems: 60, files: 3, lines: 150, items: 120, chars: 50000 };
// Whole batches are walked by one sub-agent per window (SKILL.md Step 3, Windows): a file's walk
// grows its conversation by `fileTokens` - the thinking blocks stay in it for the whole run, plus
// probes and the Write - and by a `charsPerToken`th of the characters its Reads bring, and a
// conversation that passes about 165k tokens is compacted, which loses every bundle it read. A window
// holds `tokens` of walk (the walker's own start adds about 25k) and at most `files` files; a target
// whose whole walk fits one window is walked in the main conversation. Until 0.26 a window held
// 100k and 6 files: on a 115-file run that was 63 windows, 37 of them a single file behind a
// multi-MB bundle, and 63 walker starts. With bundles back under 256 KB, light files fill a
// window up to 10 and the walk stays below the compaction line.
const windowLimits = { tokens: 130000, fileTokens: 14000, charsPerToken: 3, files: 10, outTokens: 50000 };
// What a walk writes is its time: windows ran at ~100 output tokens a second, and a window's output
// followed its checklist items and its written lines (2026-11-05, 13 windows: 15k-77k tokens, 2-12
// minutes). `outTokens` caps a window's estimate, so that no window outlasts the others by far;
// a mechanical file's walk is the gate's two questions.
const outputCost = { perItem: 100, perChangedLine: 60, mechanical: 1500 };
function walkOutput({ items = 0, changed = 0, mechanical = false } = {}) {
  return mechanical ? outputCost.mechanical : items * outputCost.perItem + changed * outputCost.perChangedLine;
}
// What a target's cross-file pass writes, by its files - the time that follows the target's last
// window, which the workflow's queue counts in (review-windows.js): seven passes of one run wrote
// 7k-52k tokens, 21k-27k for 9-45 files and 52k for 123 (2026-11-12).
const crossOutputCost = { base: 20000, perFile: 250 };
const crossOutput = (files = 0) => crossOutputCost.base + files * crossOutputCost.perFile;
// A Read shows at most 2 000 characters of a line and refuses a file over 256 KB, and a bundle
// it cannot open is a file walked blind: a bundle line past `lineChars` is cut wherever the
// plan does not need it whole, and past `bundleChars` the sections a verdict needs least go
// first, each replaced by a line saying so. The cross bundle gets the line cut only.
const bundleCaps = { lineChars: 1500, bundleChars: 200000 };
const optionalSections = ['## Folder pliku', '## Fakty spoza planu (bez wymogu)', '## Użycia składowych', '## Eksporty tego pliku i ich konsumenci', '## Spec', '## Usunięte deklaracje i ich użycia', '## Kandydaci duplikacji (jscpd)'];
// FIXED IDENTIFIERS. The two replies a window's walker ends with, which SKILL.md tells the main
// conversation to read, and the file name of a window's brief.
const windowReplies = { done: 'WINDOW DONE', stopped: 'WINDOW STOPPED', gaps: 'GAPS' };
const windowBriefName = (index) => `window${pad(index, 2)}.md`;
// The skill folder, named in the bundles' pointers to its reference files.
const skillDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

const lineList = (lines) => lines.map((line) => `L${line}`).join(', ');
const short = (p, root) => (root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
const capped = (items, limit = 8) => (items.length > limit ? `${items.slice(0, limit).join(', ')} (+${items.length - limit})` : items.join(', '));
const pad = (number, width) => String(number).padStart(width, '0');
const partWidth = (files) => Math.max(2, String(files + 2).length);
// `<stem>.partNN.md` next to the report: the file number, padded like every part of the target.
const partPathOf = (reportPath, number, files) => `${String(reportPath).replace(/\\/g, '/').replace(/\.md$/i, '')}.part${pad(number, partWidth(files))}.md`;

// A bundle within bundleCaps. `keepWhole` names the section whose lines are never cut (the plan:
// an item's text is what its verdict answers); `dropOptional` false keeps every section.
function fitBundle(text, { caps = bundleCaps, keepWhole = '## Plan', dropOptional = true } = {}) {
  const cut = (line) => (line.length > caps.lineChars ? `${line.slice(0, caps.lineChars)} … (+${line.length - caps.lineChars} znaków)` : line);
  let whole = false;
  let lines = text.split('\n').map((line) => {
    if (line.startsWith('## ')) whole = line === keepWhole;
    return whole ? line : cut(line);
  });
  for (const heading of dropOptional ? optionalSections : []) {
    if (lines.join('\n').length <= caps.bundleChars) break;
    const start = lines.indexOf(heading);
    if (start < 0) continue;
    let end = start + 1;
    while (end < lines.length && !lines[end].startsWith('## ')) end++;
    lines = [...lines.slice(0, start + 1), '', '- pominięte: paczka przekroczyła limit odczytu (Read)', '', ...lines.slice(end)];
  }
  return lines.join('\n');
}

// The severity lead line a finding copies: `🔴 **High**`.
function severityText(level) {
  const severity = render.severities.find((s) => s.key === level);
  return severity ? `${severity.emoji} **${severity.label}**` : level;
}

// The lines of a text as Read numbers them: a trailing newline opens no line of its own.
function lineCountOf(text) {
  if (typeof text !== 'string') return null;
  const count = text.split('\n').length;
  return text.endsWith('\n') ? count - 1 : count;
}

// What each walked item of one file owes the facts and probes. A fact binds the FIRST item
// of the plan, in plan order, whose `facts` names its kind: one item answers for it, never
// two. A strong fact contradicts an OK; a hint fact - every fact, when the facts were read
// from part of the repository only - and a probe hit are lines the verdict must answer. A
// fact no walked item names, and no `{ fact }` probe points at, is information only.
// `text` is null for a file with no readable content (deleted, binary): no probe runs on it.
// `answers` are the file's repo-facts.cjs answers by name, one per item whose `answer` names it.
// `staticFile`: the file's entry of static.json (static-checks.cjs run) - its in-change hits bind
// their items (`decides` as `static`, `points` as a probe hit), its `decided` items with no such
// hit close, its partial items' `clean` rules are printed for the walker to skip.
function bindFile({ plan, instructions, filePath, text, facts = [], context = {}, partial = false, answers = {}, changedText = null, staticFile = null }) {
  const entries = new Map();
  const entry = (address) => {
    if (!entries.has(address)) entries.set(address, { strong: [], hints: [], probes: new Map(), static: [] });
    return entries.get(address);
  };
  const steps = plan.map((step) => ({ step, instruction: instructions.get(step.id) })).filter((s) => s.instruction);
  const planned = new Set(steps.flatMap(({ step }) => step.numbers.map((n) => `${step.id}#${n}`)));
  const staticHit = new Set();
  for (const hit of (staticFile && staticFile.hits) || []) {
    if (!hit.inChange || !planned.has(hit.address)) continue;
    staticHit.add(hit.address);
    if (hit.level === 'decides') {
      entry(hit.address).static.push({ line: hit.line, endLine: hit.endLine, rule: hit.rule, message: hit.message });
    } else {
      const at = entry(hit.address).probes;
      const texts = at.get(hit.line) || [];
      const shown = `${hit.rule} - ${hit.message}`;
      if (!texts.includes(shown)) texts.push(shown);
      at.set(hit.line, texts);
    }
  }
  let unbound = [];
  for (const fact of facts) {
    let address = null;
    for (const { step, instruction } of steps) {
      const n = step.numbers.find((m) => ((instruction.extras.get(m) || {}).facts || []).includes(fact.kind));
      if (n !== undefined) {
        address = `${step.id}#${n}`;
        break;
      }
    }
    const shown = { kind: fact.kind, lines: fact.lines, text: fact.text };
    if (address === null) unbound.push(shown);
    else entry(address)[fact.hint || partial ? 'hints' : 'strong'].push(shown);
  }
  const pointed = new Set();
  for (const { step, instruction } of steps) {
    for (const n of step.numbers) {
      const extra = instruction.extras.get(n);
      if (!extra) continue;
      const address = `${step.id}#${n}`;
      if (extra.secondQuestion) entry(address).secondQuestion = extra.secondQuestion;
      if (extra.answer && answers[extra.answer]) entry(address).answer = answers[extra.answer];
      if (typeof text !== 'string') continue;
      for (const spec of extra.probes || []) {
        const hits = repoFacts.runProbe(spec, filePath, text, facts, context);
        if (hits.length > 0 && spec.fact !== undefined) pointed.add(spec.fact);
        for (const hit of hits) {
          const at = entry(address).probes;
          const texts = at.get(hit.line) || [];
          if (!texts.includes(hit.text)) texts.push(hit.text);
          at.set(hit.line, texts);
        }
      }
    }
  }
  unbound = unbound.filter((fact) => !pointed.has(fact.kind));
  const items = {};
  for (const [address, e] of entries) {
    const out = {};
    if (e.strong.length > 0) out.strong = e.strong;
    if (e.hints.length > 0) out.hints = e.hints;
    if (e.probes.size > 0) out.probes = [...e.probes].sort((a, b) => a[0] - b[0]).map(([line, texts]) => ({ line, text: texts.join('; ') }));
    if (e.static.length > 0) out.static = e.static;
    if (e.secondQuestion) out.secondQuestion = e.secondQuestion;
    if (e.answer) out.answer = e.answer;
    if (Object.keys(out).length > 0) items[address] = out;
  }
  // The items whose subject the file does not hold (rulebook.cjs subjectAbsent), in plan order:
  // the part check writes their `OK (brak wystąpień)` line, so the walker never reads them. An item
  // the bundle points a line at, or asks a second question about, stays the walker's, and so does
  // one with a prepared verdict, which the check writes in already.
  // A modified file (`changedText`: its changed lines with their margin) closes too the items whose
  // subject only its untouched lines hold: the scope gate reports nothing there. Of a 250-file run's
  // 141 modified files, the bundles printed the whole plan's text for lines nobody changed (2026-11-12).
  const closed = [];
  const closedUntouched = [];
  for (const { step, instruction } of steps) {
    for (const n of step.numbers) {
      const address = `${step.id}#${n}`;
      const extra = instruction.extras.get(n);
      if (items[address] || (extra && extra.unverified) || !extra || !extra.subject) continue;
      if (rulebook.subjectAbsent(extra, text)) closed.push(address);
      else if (typeof changedText === 'string' && rulebook.subjectAbsent(extra, changedText)) {
        closed.push(address);
        closedUntouched.push(address);
      }
    }
  }
  // A static check that settled the item with no hit in the change closes it too - under the same
  // exceptions: a fact, probe, second question or prepared verdict keeps it the walker's.
  const closedStatic = [];
  const decided = new Set((staticFile && !staticFile.error && staticFile.decided) || []);
  const staticClean = {};
  const staticRest = [];
  for (const { step, instruction } of steps) {
    for (const n of step.numbers) {
      const address = `${step.id}#${n}`;
      const extra = instruction.extras.get(n);
      const clean = staticFile && staticFile.clean && staticFile.clean[address];
      if (clean && clean.length && !staticHit.has(address)) {
        staticClean[address] = clean;
        if (rulebook.staticRestFor(extra, { path: filePath, clean })) staticRest.push(address);
      }
      if (!decided.has(address) || closed.includes(address) || items[address] || staticHit.has(address) || (extra && extra.unverified)) continue;
      closed.push(address);
      closedStatic.push(address);
    }
  }
  return {
    items,
    info: unbound,
    ...(closed.length > 0 ? { closed } : {}),
    ...(closedUntouched.length > 0 ? { closedUntouched } : {}),
    ...(closedStatic.length > 0 ? { closedStatic } : {}),
    ...(Object.keys(staticClean).length > 0 ? { staticClean } : {}),
    ...(staticRest.length > 0 ? { staticRest } : {}),
  };
}

// A binding kept to the lines a walk reads (a data file read in ranges, readRangesOf): a fact or a
// probe hit elsewhere in the file points at a line the walker never sees, and a verdict could only
// guess at it - the base translation file's bundle listed every duplicate phrase of its 3,000
// lines, 35 kB, for a diff of ten keys (2026-11-02). A fact keeps the lines inside the ranges, and
// goes when none is left.
// A narrowed fact's text keeps the parts naming its kept lines (`…: "A" - a (L56); "B" - b (L870)`
// keeps `"B" - b (L870)`), or its first 300 characters.
function narrowText(text, kept) {
  const value = String(text);
  const re = new RegExp(`(?<![\\w])L(?:${kept.join('|')})(?!\\d)`);
  const colon = value.indexOf(': ');
  const prefix = colon > 0 && colon < 160 ? value.slice(0, colon + 2) : '';
  const parts = value.slice(prefix.length).split('; ').filter((part) => re.test(part));
  if (parts.length > 0) return `${prefix}${parts.join('; ').replace(/\.?$/, '.')}`;
  return value.length > 300 ? `${value.slice(0, 300)} …` : value;
}

function narrowBinding(bound, ranges) {
  const within = (line) => ranges.some(([from, to]) => line >= from && line <= to);
  const keepFacts = (facts) => (facts || []).map((fact) => {
    const lines = fact.lines.filter(within);
    return lines.length === fact.lines.length ? fact : { ...fact, lines, text: narrowText(fact.text, lines) };
  }).filter((fact) => fact.lines.length > 0);
  const items = {};
  for (const [address, binding] of Object.entries(bound.items || {})) {
    const out = {};
    const strong = keepFacts(binding.strong);
    const hints = keepFacts(binding.hints);
    const probes = (binding.probes || []).filter((hit) => within(hit.line));
    if (strong.length) out.strong = strong;
    if (hints.length) out.hints = hints;
    if (probes.length) out.probes = probes;
    if (binding.static) out.static = binding.static;
    if (binding.secondQuestion) out.secondQuestion = binding.secondQuestion;
    if (binding.answer) out.answer = binding.answer;
    if (Object.keys(out).length > 0) items[address] = out;
  }
  return { ...bound, items, info: keepFacts(bound.info) };
}

// The lines one item's verdict owes, as the bundle prints them under the item.
function renderBinding(binding) {
  if (!binding) return [];
  const out = [];
  for (const fact of binding.strong || []) out.push(`  - ${linePrefix.strong} [${fact.kind}] ${lineList(fact.lines)}: ${fact.text}`);
  for (const fact of binding.hints || []) out.push(`  - ${linePrefix.hint} [${fact.kind}] ${lineList(fact.lines)}: ${fact.text}`);
  const shown = [
    ...(binding.static || []).map((hit) => `  - ${staticPrefix} L${hit.line}${hit.endLine && hit.endLine !== hit.line ? `-L${hit.endLine}` : ''}: ${hit.rule} - ${hit.message}`),
    ...(binding.probes || []).map((hit) => `  - ${linePrefix.probe} L${hit.line}: ${hit.text}`),
  ];
  out.push(...shown.slice(0, shown.length > staticLineCap + 1 ? staticLineCap : shown.length));
  if (shown.length > staticLineCap + 1) out.push(`  - … i ${shown.length - staticLineCap} kolejnych`);
  if (binding.secondQuestion) out.push(`  - ${linePrefix.second} ${binding.secondQuestion}`);
  if (binding.answer) out.push(`  - ${linePrefix.answer} ${binding.answer}`);
  return out;
}

function renderExports(rows, root) {
  return rows.map((row) => {
    const where = row.importers.length > 0
      ? capped(row.importers.map((q) => short(q, root)))
      : `brak konsumenta w repozytorium - ${row.own ? 'używany tylko w tym pliku' : 'nieużywany nawet w tym pliku'}`;
    const tests = row.tests.length > 0 ? `; testy: ${capped(row.tests.map((q) => short(q, root)))}` : '';
    return `- L${row.line} \`${row.name}\`: ${where}${tests}`;
  });
}

// repo-facts' membersByFile rows: where each public member's name falls.
function renderMembers(rows, root) {
  return rows.map((row) => {
    const where = [];
    if (row.inFile) where.push('w tym pliku');
    if (row.template) where.push('szablon');
    if (row.files.length > 0) where.push(`pliki: ${capped(row.files.map((q) => short(q, root)))}`);
    if (row.tests.length > 0) where.push(`testy: ${capped(row.tests.map((q) => short(q, root)))}`);
    const none = row.framework ? 'nigdzie - wywołuje ją framework' : 'nigdzie poza deklaracją';
    return `- L${row.line} \`${row.cls}.${row.name}\`: ${where.length > 0 ? where.join('; ') : none}`;
  });
}

// repo-facts' specsByFile rows: the specs importing the file and their cases. The file's own spec
// (its name with `.spec`) is listed with its cases; so are the specs of a file that has none of its
// own, up to `specCaps.casesOf` of them. Every other spec is a name: an enum imported by forty specs
// listed 22 kB of their test titles in its bundle (2026-10-30), none of them about the enum.
const specCaps = { cases: 25, casesOf: 2, names: 8 };
function renderSpecs(specs, root, filePath = null) {
  if (specs.length === 0) return ['- żaden spec nie importuje tego pliku'];
  const stem = filePath ? path.posix.basename(String(filePath)).replace(/\.[cm]?[jt]sx?$/i, '') : null;
  const own = (s) => stem !== null && path.posix.basename(String(s.path)).replace(/\.(?:spec|test)\.[cm]?[jt]sx?$/i, '') === stem;
  const mine = specs.filter(own);
  const others = specs.filter((s) => !own(s));
  const withCases = mine.length > 0 ? mine : others.length <= specCaps.casesOf ? others : [];
  const out = withCases.map((s) => `- ${short(s.path, root)}: ${s.cases.length > 0
    ? capped(s.cases.map((c) => `${c.kind} L${c.line} "${c.title}"`), specCaps.cases)
    : 'bez przypadków describe/it'}`);
  const named = specs.filter((s) => !withCases.includes(s));
  if (named.length > 0) {
    out.push(`- ${mine.length > 0 ? 'inne spec' : 'spec'} importujące ten plik, bez przypadków (${named.length}): ${capped(named.map((s) => `${short(s.path, root)} (${s.cases.length})`), specCaps.names)}`);
  }
  return out;
}

function renderCandidates(candidates, withPath, numbered = false) {
  // `copies` is there when the scan named only some of them (duplication-scan.cjs sourceLimit).
  const rest = (c) => (c.copies ? ` i ${c.copies - 1 - c.sources.length} kolejnych miejsc` : '');
  // The cross bundle numbers them: the address of each one's line in the questions block.
  const label = (k) => (numbered ? `${questionIds.candidate}#${k + 1}: ` : '');
  return candidates.map((c, k) => `- ${label(k)}${withPath ? `${c.path}:` : 'L'}${c.lines} powtarza ${c.sources.join('; ')}${rest(c)} (${c.kinds.join(', ')})`);
}

// The fixed severity of an item's findings in this file: `severityInSpec` in a spec file, else
// its own `severity`, else null (the instruction's, printed under its heading, applies).
function itemSeverity(extra, spec) {
  if (!extra) return null;
  return (spec && extra.severityInSpec) || extra.severity || null;
}

// What the plan says of one item beyond its text (rulebook extras): the severity its finding
// carries when it differs from the instruction's, the partner items of this plan stating the
// same requirement, the verdict to copy when no review can reach a better one, what an OK cites,
// and the items of this plan an OK may name because the item hands them part of its subject.
function renderItemRules(instruction, address, extra, inPlan, spec = false) {
  if (!extra) return [];
  const out = [];
  const severity = itemSeverity(extra, spec);
  if (severity && severity !== instruction.severity) out.push(`  - ${itemPrefix.severity} ${severityText(severity)}`);
  const partners = (extra.sameAs || []).filter((partner) => inPlan.has(partner));
  if (partners.length > 0) out.push(`  - ${itemPrefix.sameAs} ${partners.join(', ')}`);
  if (extra.unverified) out.push(`  - ${itemPrefix.prepared} [ ] ${address} — NIEZWERYFIKOWANE: ${extra.unverified}`);
  if (extra.okEvidence) out.push(`  - ${itemPrefix.evidence} ${extra.okEvidence}`);
  const handoff = (extra.handoff || []).filter((target) => inPlan.has(target));
  if (handoff.length > 0) out.push(`  - ${itemPrefix.handoff} ${handoff.join(', ')} - OK tej pozycji może wskazać ten adres obok linii, gdy to, co widzisz, jest jego przedmiotem`);
  return out;
}

// The few rules of the part's format this file's plan can break, each only when it can: the
// check refuses exactly these, and a line read next to the plan costs less than a refusal.
function renderWriteRules({ file, kind, instructions, bound, lineCount }) {
  const steps = (kind ? kind.plan : []).map((step) => ({ step, instruction: instructions.get(step.id) })).filter((s) => s.instruction);
  const extras = steps.flatMap(({ step, instruction }) => step.numbers.map((n) => instruction.extras.get(n)).filter(Boolean));
  const out = ['## Zapis części', ''];
  out.push(`- Jeden Write: znaleziska, blok \`<!-- checklist: ${file.path}\`, marker \`<!-- coverage: ${file.path} <sprawdzone>/${file.checklistTotal} -->\`.`);
  out.push('- `NARUSZENIE (<linie z pola Linia>)` ma w tej części znalezisko z adresem w polu Reguła; jedno znalezisko nazywa najwyżej jedną pozycję instrukcji.');
  out.push(lineCount !== null && lineCount >= 20
    ? `- OK cytuje linie, z których odczytano werdykt, nigdy ${Math.ceil(lineCount / 2)}+ z ${lineCount} linii; zakres adresów tylko z \`OK (brak wystąpień)\` albo \`BRAMKA\`.`
    : '- Zakres adresów (`general#1-5`) tylko z `OK (brak wystąpień)` albo `BRAMKA`; OK z liniami albo ścieżką należy do jednej pozycji.');
  if (Object.keys(bound.items).length > 0) {
    out.push(`- Pozycja z \`${linePrefix.strong}\`, \`${linePrefix.hint}\`, \`${linePrefix.probe}\` albo \`${linePrefix.second}\`: własna linia, dowód cytuje każdą wskazaną linię; ${linePrefix.strong} ustępuje tylko \`fakt nie dotyczy: <czemu>\`.`);
  }
  const perFile = steps.filter(({ instruction }) => instruction.findings === 'per-file').map(({ step }) => step.id);
  if (perFile.length > 0) out.push(`- ${perFile.join(', ')}: jedno znalezisko na plik, pole Reguła wymienia każdą złamaną pozycję; OK spełnione w innym pliku może objąć zakres jej pozycji ścieżką tego pliku.`);
  if (steps.some(({ instruction }) => instruction.severity) || extras.some((extra) => extra.severity || extra.severityInSpec)) {
    out.push('- Znalezisko pod pozycją z ważnością stałą ma tę ważność (przy kilku adresach najwyższą).');
  }
  if (Object.values(bound.items).some((b) => (b.static || []).length)) out.push(`- \`${staticPrefix}\` to werdykt narzędzia: pozycja dostaje \`NARUSZENIE\` z tymi liniami, nigdy OK.`);
  if (bound.staticClean) out.push(`- \`${staticClean} - <reguły>\` pod pozycją: te reguły narzędzie sprawdziło w zmienionych liniach - tej części pozycji nie przechodzisz.`);
  if (bound.staticRest) out.push(`- \`${staticClean} - <reguły> (${staticRestNote})\`: pozycja ma wypisaną tylko resztę reguły, której narzędzie nie rozstrzyga - przechodzisz tylko ją; werdykt i znalezisko należą do całej pozycji.`);
  if (extras.some((extra) => extra.unverified)) out.push('- Gotowy werdykt dopisuje hook, gdy linii brak; OK takiej pozycji jest odrzucane.');
  if ((bound.closed || []).length > 0) {
    out.push(`- Pozycje zamknięte przez skrypt dopisuje hook jako \`OK (${closedEvidence})\`: nie piszesz ich linii. Gdy mimo to widzisz w pliku ich przedmiot, daj pozycji własną linię z werdyktem - Twoja linia wygrywa.`);
  }
  out.push('- Szkielet bloku niżej: adresy w kolejności planu, `…` to miejsce werdyktu; linię z zakresem rozbij, gdy któraś jej pozycja nie jest `OK (brak wystąpień)` ani `BRAMKA`.', '', ...renderSkeleton({ file, kind, instructions, bound }));
  return out;
}

// The lines a bound item's verdict cites: its facts' and probes' lines, in order.
function pointedLinesOf(binding) {
  const lines = new Set();
  for (const fact of [...(binding.strong || []), ...(binding.hints || [])]) for (const line of fact.lines) lines.add(line);
  for (const hit of binding.probes || []) lines.add(hit.line);
  for (const hit of binding.static || []) lines.add(hit.line);
  return [...lines].sort((a, b) => a - b);
}

// The part's checklist block to fill (Step 4 format), so its addresses come in plan order and its
// pointed lines are already there: a run of an instruction's items with nothing pointed at shares
// one line, an item the bundle binds has its own, and a prepared verdict is left out - the part
// check writes it in (check-part.cjs fillPart). `…` is where the verdict goes.
// FIXED IDENTIFIER (stack-carry.cjs drops it from a line narrowed to one item): what a line of
// several items may say. The rule stands in the list above the skeleton too, and 42 refused
// items of two runs were still one OK with lines across such a line (2026-11-30, 2026-12-02).
const skeletonRangeNote = ' [zakres: tylko brak wystąpień albo BRAMKA, inaczej osobne linie]';
function renderSkeleton({ file, kind, instructions, bound }) {
  const out = [];
  const closed = new Set(bound.closed || []);
  for (const step of kind ? kind.plan : []) {
    const instruction = instructions.get(step.id);
    if (!instruction) continue;
    let run = [];
    const flush = () => {
      if (run.length) out.push(`[x] ${step.id}#${rulebook.formatItemSpec(run).replace(/,/g, ',#')} — …${run.length > 1 ? skeletonRangeNote : ''}`);
      run = [];
    };
    for (const n of step.numbers) {
      const extra = instruction.extras.get(n) || {};
      const binding = bound.items[`${step.id}#${n}`];
      if (extra.unverified || closed.has(`${step.id}#${n}`)) {
        flush();
      } else if (binding) {
        flush();
        const lines = pointedLinesOf(binding);
        out.push(`[x] ${step.id}#${n} — …${lines.length ? ` (${lineList(lines)})` : ''}${binding.secondQuestion ? `; ${linePrefix.second} …` : ''}`);
      } else {
        run.push(n);
      }
    }
    flush();
  }
  return [`    <!-- checklist: ${file.path}`, ...out.map((line) => `    ${line}`), '    -->', `    <!-- coverage: ${file.path} <sprawdzone>/${file.checklistTotal} -->`];
}

// The items whose verdict owes an answer to a line of this bundle, in plan order - the list the
// check enforces, gathered so the reviewer never searches the bundle for them. `## Do odpowiedzi`
// is a FIXED IDENTIFIER: references/walk.md Step 3 point 2 names it.
function renderDuties({ kind, instructions, bound }) {
  const out = [];
  for (const step of kind ? kind.plan : []) {
    const instruction = instructions.get(step.id);
    if (!instruction) continue;
    for (const n of step.numbers) {
      const address = `${step.id}#${n}`;
      const b = bound.items[address] || {};
      const extra = instruction.extras.get(n) || {};
      const what = [];
      if ((b.strong || []).length) what.push(`${linePrefix.strong} ${b.strong.map((f) => lineList(f.lines)).join(', ')}`);
      if ((b.hints || []).length) what.push(`${linePrefix.hint} ${b.hints.map((f) => lineList(f.lines)).join(', ')}`);
      if ((b.static || []).length) what.push(`${staticPrefix} ${b.static.map((h) => `L${h.line}`).join(', ')}`);
      if ((b.probes || []).length) what.push(`${linePrefix.probe} ${b.probes.map((h) => `L${h.line}`).join(', ')}`);
      if (b.secondQuestion) what.push(linePrefix.second.replace(/:$/, ''));
      // A prepared verdict owes nothing: the check writes it in.
      if (extra.unverified && !what.length) continue;
      if ((extra.sameAs || []).length) what.push(itemPrefix.sameAs.replace(/:$/, ''));
      if (what.length) out.push(`- ${address}: ${what.join('; ')}`);
    }
  }
  return out;
}

// One file's bundle. `kind` is the file's kind from the rulebook (null when none matches),
// `bound` what bindFile returned for it, `exports`, `members` and `specs` its rows of repo-facts'
// exportsByFile, membersByFile and specsByFile (`specs` null for a file that is no source
// script), `lineCount` the lines of its content (null without one), `partPath` the part it is
// written to, `batch` the paths walked in the same response (null for a file walked alone) and
// `next` the `## Dalej` lines of the batch's last bundle (renderNext).
const mechanicalReasons = { rename: 'sama zmiana nazwy lub miejsca pliku', imports: 'tylko importy', format: 'tylko formatowanie' };

// What the script found about a mechanical file (mechanical.cjs): what its diff did, and - when
// the target's renames taught words - where the old ones are still in the reviewed revision, the
// first answer to "did the change break something".
function renderMechanical(file, { reason, map = {}, leftovers = { total: 0, hits: [] } }) {
  const words = Object.entries(map).map(([from, to]) => `\`${from}\` → \`${to}\``).join(', ');
  const out = [
    `Cały diff tego pliku: ${reason === 'substitution' ? `podmiana słów ${words}` : mechanicalReasons[reason] || reason}.`,
    `Sprawdź to w diffie. Zgadza się: tylko dwa pytania bramki zmian mechanicznych (references/walk.md, Step 3) i marker \`<!-- coverage: ${file.path} mechanical -->\` bez bloku checklisty. Zmieniona linia, której ta sekcja nie wyjaśnia, to zachowanie: checklista jak zwykle.`,
  ];
  if (Object.keys(map).length > 0) {
    out.push('', leftovers.total > 0
      ? `Stare słowa w przeglądanej rewizji (${leftovers.total}${leftovers.hits.length < leftovers.total ? `, pokazane ${leftovers.hits.length}` : ''}):`
      : 'Stare słowa w przeglądanej rewizji: nigdzie - żadna referencja nie została.');
    for (const hit of leftovers.hits) out.push(`- ${hit.path}:${hit.line}: ${hit.text}`);
  }
  return out;
}

// The names whose declaration this file's diff removed (mechanical.cjs removedDeclarations) and
// where the reviewed revision still uses them - the first answer to "did the change break
// something", which the walk otherwise searched for name by name.
function renderRemoved(removed, root) {
  return removed.map(({ name, total, hits }) => (total === 0
    ? `- \`${name}\`: nigdzie - żadne użycie nie zostało`
    : `- \`${name}\`: ${total} ${total === 1 ? 'miejsce' : 'miejsc(a)'} - ${capped(hits.map((h) => `${short(h.path, root)}:${h.line}`), 8)}${total > hits.length ? ' …' : ''}`));
}

// The file's folder in the reviewed revision: its files, and each subfolder with the files directly
// in it (`tests/`, a `ui-*` child). A third of a run's Globs listed a folder - whether a spec, a
// stylesheet or a sibling exists - and 45 of them came back empty from a gitignored snapshot
// (2026-11-12). `paths` are the revision's source paths the facts read.
const folderCaps = { entries: 30 };
function folderListing(filePath, paths) {
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/') + 1) : '';
  const files = [];
  const subs = new Map();
  for (const p of paths) {
    if (!p.startsWith(dir)) continue;
    const rest = p.slice(dir.length).split('/');
    if (rest.length === 1) files.push(rest[0]);
    else if (rest.length === 2) subs.set(rest[0], [...(subs.get(rest[0]) || []), rest[1]]);
    else if (!subs.has(rest[0])) subs.set(rest[0], []);
  }
  const lines = [
    ...files.sort().map((name) => `- ${name}`),
    ...[...subs].sort(([a], [b]) => a.localeCompare(b)).map(([name, inner]) => `- ${name}/${inner.length > 0 ? `: ${capped(inner.sort(), 6)}` : ''}`),
  ];
  if (lines.length === 0) return [];
  return lines.length > folderCaps.entries ? [...lines.slice(0, folderCaps.entries), `- … (+${lines.length - folderCaps.entries})`] : lines;
}

function renderBundle({
  file, kind, instructions, bound = { items: {}, info: [] }, exports = [], members = [], specs = null, candidates = [], factRoot = '',
  partial = false, lineCount = null, partPath = null, batch = null, next = null, mechanical = null, fullPath = null, removed = [], hints = [],
  folder = [], diff = null,
}) {
  const diffSection = typeof diff === 'string' ? renderDiffSection(diff) : [];
  const out = [`# ${file.path}`, ''];
  out.push(kind
    ? `- rodzaj: ${kind.name} - ${kind.role}`
    : '- rodzaj: brak - żaden rodzaj pliku nie opisuje tej ścieżki; recenzja tylko wobec CLAUDE.md i punktów uniwersalnych');
  const changed = file.status === 'A' ? 'cały plik' : file.status === 'D' ? 'brak (plik usunięty)' : (file.changedLines || 'brak');
  const closed = new Set(bound.closed || []);
  const closedNote = closed.size > 0 ? ` (${closed.size} zamknął skrypt: przedmiotu brak w pliku${(bound.closedStatic || []).length ? ` albo ${staticClean}` : ''})` : '';
  out.push(`- status: ${file.status}${file.oldPath ? ` (dawniej ${file.oldPath})` : ''}; zmienione linie: ${changed}; pozycji planu: ${file.checklistTotal}${closedNote}`);
  // What the walk needs of a rename, here rather than in every walker's system prompt.
  if (/^R/.test(file.status || '') && file.oldPath) {
    out.push(`- zmiana nazwy: nazwę i miejsce porównujesz parą \`${file.oldPath} → ${file.path}\`, nie diffem; diff pokazuje \`rename from\`/\`rename to\` i tylko naprawdę zmienione hunki - plik nie jest "cały nowy"${file.changedLines === '' ? '; zmienione linie puste: sama zmiana nazwy, nie usunięcie treści' : ''}`);
  }
  // The file's length beside its content: a line number past it is another file's (a refused
  // part's most common cause, 2026-11-02).
  if (file.contentPath) out.push(`- treść: ${file.contentPath}${lineCount ? ` (${lineCount} linii - numer większy to linia innego pliku albo diffu)` : ''}`);
  if (file.contentPath && file.readRanges) {
    out.push(`- odczyt treści: plik danych - tylko zakresy ${file.readRanges.map(([from, to]) => `L${from}-${to}`).join(', ')} (Read z offset i limit: ${rangeReads(file.readRanges)}); reszty pliku diff nie dotknął, a fakty skryptu ją obejmują`);
  }
  if (file.diffPath) out.push(diffSection.length ? `- diff: ${diffHere}` : `- diff: ${file.diffPath}`);
  if (partPath) out.push(`- część: ${partPath}`);
  if (batch) out.push(`- partia: ${batch.join(', ')} - przejścia po kolei, części razem w jednej odpowiedzi`);
  if (factRoot) out.push(`- ścieżki w faktach: względem \`${factRoot}/\``);
  if (partial) out.push('- fakty z części repozytorium (limit, błąd git albo konsument w projekcie spoza czytanych): każdy fakt tylko wskazuje linię');
  if (mechanical) out.push('', '## Zmiana mechaniczna (wykryta przez skrypt)', '', ...renderMechanical(file, mechanical));
  // A mechanical file's short bundle (`fullPath` names the full one): the two questions of the gate
  // need no item text, and a plan's text was 22 kB of the 28 kB a mechanical file's walk read
  // (2026-10-27). A walker that finds behaviour in the diff walks the checklist by the full bundle.
  if (mechanical && fullPath) {
    out.push('', '## Plan (skrót)', '', `Pełny plan z treścią pozycji: ${fullPath} - przeczytaj go (Read), gdy diff zmienia zachowanie: wtedy przechodzisz checklistę według tamtej paczki.`);
    for (const step of kind ? kind.plan : []) {
      const instruction = instructions.get(step.id);
      if (instruction) out.push(`- ${instruction.name} (\`${step.id}:${rulebook.formatItemSpec(step.numbers)}\`)`);
    }
    out.push('');
    if (exports.length > 0) out.push('## Eksporty tego pliku i ich konsumenci', '', ...renderExports(exports, factRoot), '');
    if (removed.length > 0) out.push('## Usunięte deklaracje i ich użycia', '', ...renderRemoved(removed, factRoot), '');
    out.push('## Zapis części', '', `- Zmiana mechaniczna: jeden Write - znaleziska dwóch pytań bramki (o ile są) i marker \`<!-- coverage: ${file.path} mechanical -->\`, bez bloku checklisty.`, '');
    out.push(...diffSection);
    if (next) out.push('## Dalej', '', ...next, '');
    return `${out.join('\n').replace(/\n+$/, '')}\n`;
  }
  if (kind && kind.notes.length > 0) {
    out.push('', 'Uwagi rodzaju:');
    for (const note of kind.notes) out.push(`- ${note}`);
  }
  if (kind && kind.plan.length > 0) {
    const duties = renderDuties({ kind, instructions, bound });
    out.push('', '## Do odpowiedzi', '', ...(duties.length ? duties : ['—']));
  }
  out.push('', '## Plan', '');
  if (!kind || kind.plan.length === 0) out.push('Brak pozycji do przejścia.', '');
  const inPlan = new Set((kind ? kind.plan : []).flatMap((step) => step.numbers.map((n) => `${step.id}#${n}`)));
  const spec = rulebook.reSpecFile.test(file.path);
  for (const step of kind ? kind.plan : []) {
    const instruction = instructions.get(step.id);
    if (!instruction) continue;
    out.push(`### ${instruction.name} (\`${step.id}:${rulebook.formatItemSpec(step.numbers)}\`)`);
    if (instruction.gate) out.push(`Bramka: ${instruction.gate}`);
    if (instruction.severity) out.push(`Ważność stała: ${severityText(instruction.severity)}`);
    const byStatic = new Set(bound.closedStatic || []);
    const shut = step.numbers.filter((n) => closed.has(`${step.id}#${n}`) && !byStatic.has(`${step.id}#${n}`));
    if (shut.length > 0) out.push(`- zamknięte przez skrypt (przedmiotu brak w pliku; linie dopisze hook): ${step.id}#${rulebook.formatItemSpec(shut).replace(/,/g, ',#')}`);
    const settled = step.numbers.filter((n) => byStatic.has(`${step.id}#${n}`));
    if (settled.length > 0) out.push(`- zamknięte przez skrypt (${staticClean}; linie dopisze hook): ${step.id}#${rulebook.formatItemSpec(settled).replace(/,/g, ',#')}`);
    // A prepared verdict is the rulebook's answer for an item no reading of the code settles
    // (unit-tests#24-25: test-first order, a green run): the check writes it in, so its text is
    // nothing to walk - 45 of 174 files of one run had it as their only open items (2026-11-02).
    const ready = step.numbers.filter((n) => !closed.has(`${step.id}#${n}`) && (instruction.extras.get(n) || {}).unverified);
    if (ready.length > 0) out.push(`- ${itemPrefix.prepared.replace(/:$/, '')} (linie dopisze hook, nie przechodzisz): ${step.id}#${rulebook.formatItemSpec(ready).replace(/,/g, ',#')}`);
    for (const n of step.numbers) {
      const address = `${step.id}#${n}`;
      if (closed.has(address) || ready.includes(n)) continue;
      const rest = (bound.staticRest || []).includes(address) ? ((instruction.extras.get(n) || {}).static || {}).rest : null;
      out.push(`- ${address}: ${rest || instruction.items.get(n)}`);
      out.push(...renderBinding(bound.items[address]));
      if (bound.staticClean && bound.staticClean[address]) out.push(`  - ${staticClean} - ${bound.staticClean[address].join(', ')}${rest ? ` (${staticRestNote})` : ''}`);
      out.push(...renderItemRules(instruction, address, instruction.extras.get(n), inPlan, spec));
    }
    out.push('');
  }
  if (exports.length > 0) out.push('## Eksporty tego pliku i ich konsumenci', '', ...renderExports(exports, factRoot), '');
  if (members.length > 0) {
    out.push('## Użycia składowych', '', 'Gdzie pada nazwa (całe słowo): ten plik, jego szablon, pliki importujące klasę i ich szablony.', ...renderMembers(members, factRoot), '');
  }
  if (specs) out.push('## Spec', '', ...renderSpecs(specs, factRoot, file.path), '');
  if (folder.length > 0) out.push('## Folder pliku', '', 'Pliki źródłowe folderu tego pliku w recenzowanej rewizji (podfolder: jego pliki) - zamiast Glob:', ...folder, '');
  if (removed.length > 0) out.push('## Usunięte deklaracje i ich użycia', '', 'Nazwy, których deklarację usunął diff tego pliku, i gdzie przeglądana rewizja ich jeszcze używa (całe słowo):', ...renderRemoved(removed, factRoot), '');
  // pattern-checks.cjs: what a regular expression found on the added lines. Each is a candidate for
  // the item it names - the reviewers of 2026-11-06 raised four such points on walked files.
  if (hints.length > 0) out.push('## Wzorce wykryte skryptem', '', 'Na dodanych liniach skrypt znalazł wzorce, które mogą łamać wskazany punkt. Przy tym punkcie każdy potwierdzasz znaleziskiem albo odrzucasz po przeczytaniu kodu - nie pomijasz:', ...hints.map((h) => `- L${h.line} → ${h.item}: ${h.note}`), '');
  if (candidates.length > 0) out.push('## Kandydaci duplikacji (jscpd)', '', ...renderCandidates(candidates, false), '');
  if (bound.info.length > 0) {
    out.push('## Fakty spoza planu (bez wymogu)', '');
    for (const fact of bound.info) out.push(`- [${fact.kind}] ${lineList(fact.lines)}: ${fact.text}`);
    out.push('');
  }
  if (kind && kind.plan.length > 0) out.push(...renderWriteRules({ file, kind, instructions, bound, lineCount }), '');
  out.push(...diffSection);
  if (next) out.push('## Dalej', '', ...next, '');
  return `${fitBundle(out.join('\n')).replace(/\n+$/, '')}\n`;
}

// FIXED IDENTIFIER (walk.md Step 3 point 1): the section a short diff rides in, so a file costs
// two Reads - bundle and content - instead of three. A sample of 12 walkers made 41 Reads of
// bundles, 51 of contents and 25 of diffs (2026-11-30). The content stays a file of its own: the
// line numbers its Read prints are the ones every finding cites. A diff past `diffInline`, or with
// a line the bundle would cut (`bundleCaps.lineChars`), stays a Read of its own.
const diffHeading = '## Diff';
const diffHere = `w sekcji \`${diffHeading}\` na końcu tej paczki - osobny Read diffu zbędny`;
const diffInline = { chars: 12000, lines: 300 };
function diffInlines(patch) {
  if (typeof patch !== 'string' || !patch) return false;
  const lines = patch.replace(/\n$/, '').split('\n');
  return patch.length <= diffInline.chars && lines.length <= diffInline.lines && lines.every((line) => line.length <= bundleCaps.lineChars);
}
// A fence longer than any backtick run of the patch, so a template literal cannot close it.
function renderDiffSection(patch) {
  const longest = Math.max(2, ...(patch.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return [diffHeading, '', `${fence}diff`, ...patch.replace(/\n$/, '').split('\n'), fence, ''];
}

// Which files share a response: consecutive light ones, up to the batch limits. `entries` are
// `{ number, lines, items, chars, walker }` in walk order (`lines` null for a file without content,
// which keeps a response of its own; `chars` the size of its Reads, 0 when unknown; `walker` the key
// of its kind's walker setting, '' for none - a batch holds one setting); the result lists
// the numbers of each batch. A batch never spans a gap
// in the numbers (a resumed run's finished file), so [first, last] names exactly its members.
function planBatches(entries, limits = batchLimits) {
  const batches = [];
  let current = null;
  for (const entry of entries) {
    const light = entry.lines !== null && entry.lines <= limits.fileLines && entry.items <= limits.fileItems;
    if (light && current && current.numbers.length < limits.files
      && current.numbers[current.numbers.length - 1] + 1 === entry.number
      && current.lines + entry.lines <= limits.lines && current.items + entry.items <= limits.items
      && current.chars + (entry.chars || 0) <= limits.chars && current.walker === (entry.walker || '')) {
      current.numbers.push(entry.number);
      current.lines += entry.lines;
      current.items += entry.items;
      current.chars += entry.chars || 0;
      continue;
    }
    current = light ? { numbers: [entry.number], lines: entry.lines, items: entry.items, chars: entry.chars || 0, walker: entry.walker || '' } : null;
    batches.push(current ? current.numbers : [entry.number]);
  }
  return batches;
}

// What the walk of one file adds to its conversation, in tokens: `chars` is what its Reads bring,
// `fileTokens` what the walk itself writes and reasons - less for a file the script found
// mechanical, whose walk is the gate's two questions.
const walkTokens = (chars, fileTokens = windowLimits.fileTokens) => fileTokens + Math.ceil((chars || 0) / windowLimits.charsPerToken);
// Windows of files the script found mechanical (mechanical.cjs): a walk of two questions each, so
// more of them share a walker - a 52-file rename branch took twelve windows (2026-10-27).
const mechanicalLimits = { ...windowLimits, fileTokens: 4000, files: 25 };
// The class (planWindows `classOf`) of such a window starts with this; the rest is its walker setting.
const mechanicalClass = 'mech|';
const limitsOfClass = (cls) => (String(cls || '').startsWith(mechanicalClass) ? mechanicalLimits : windowLimits);

// Which batches share a window: `batches` are the numbers planBatches returned, `weigh(number)` the
// tokens one file's walk adds, `classOf(batch)` the walker setting its files need ('' for the
// session's own): a window holds one, so one model walks it. Empty when the whole walk fits one
// window. The cuts fall where the running weight crosses a multiple of the share every window
// gets, so that no window is a stub that pays the walker's start for a file or two; a batch over
// a limit has a window of its own.
// `weighOut(number)` is the output a file's walk writes (walkOutput): a window holds at most
// `limits.outTokens` of it.
function planWindows(batches, weigh, limits = windowLimits, classOf = () => '', limitsOf = () => limits, weighOut = () => 0) {
  const total = batches.reduce((sum, batch) => sum + batch.reduce((s, number) => s + weigh(number), 0), 0);
  const files = batches.reduce((sum, batch) => sum + batch.length, 0);
  const out = batches.reduce((sum, batch) => sum + batch.reduce((s, number) => s + weighOut(number), 0), 0);
  if (total <= limits.tokens && files <= limits.files && !(limits.outTokens && out > limits.outTokens)) return [];
  // Each run of one walker setting is cut on its own, so its windows come out even too - by the
  // limits of its class (`limitsOf`).
  const segments = [];
  for (const batch of batches) {
    const cls = classOf(batch);
    const last = segments[segments.length - 1];
    if (last && last.cls === cls) last.batches.push(batch);
    else segments.push({ cls, batches: [batch] });
  }
  return segments.flatMap((segment) => evenWindows(segment.batches, weigh, limitsOf(segment.cls), weighOut));
}

// One run of batches as even windows: one window when it fits one. A share a window cannot hold
// in whole batches leaves a stub behind each overflow: one more window, a smaller share, until
// the cut comes out at the count it was planned for. The share is the larger of the input's and
// the output's, each measured against its own limit.
function evenWindows(batches, weigh, limits, weighOut = () => 0) {
  const weights = batches.map((batch) => batch.reduce((sum, number) => sum + weigh(number), 0));
  const outs = batches.map((batch) => batch.reduce((sum, number) => sum + weighOut(number), 0));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const totalOut = outs.reduce((sum, out) => sum + out, 0);
  const outLimit = limits.outTokens || Infinity;
  const files = batches.reduce((sum, batch) => sum + batch.length, 0);
  if (total <= limits.tokens && files <= limits.files && totalOut <= outLimit) return [batches];
  const base = Math.max(Math.ceil(total / limits.tokens), Math.ceil(files / limits.files), Number.isFinite(outLimit) ? Math.ceil(totalOut / outLimit) : 1);
  // One measure for the cut: each batch's larger fraction of its limit.
  const shares = batches.map((_, k) => Math.max(weights[k] / limits.tokens, Number.isFinite(outLimit) ? outs[k] / outLimit : 0));
  const totalShare = shares.reduce((sum, share) => sum + share, 0);
  let best = null;
  for (let count = base; count <= base + 3; count++) {
    const plan = cutWindows(batches, shares, totalShare / count, { ...limits, weights, outs, outLimit });
    if (plan.length === count) return plan;
    if (!best || plan.length < best.length) best = plan;
  }
  return best;
}

// `shares` place the cuts; `limits.weights` and `limits.outs` (the input and output of each batch)
// are what a window may not exceed.
function cutWindows(batches, shares, share, limits) {
  const windows = [];
  let current = null;
  let tokens = 0;
  let out = 0;
  let before = 0;
  batches.forEach((batch, k) => {
    const weight = limits.weights[k];
    const written = limits.outs[k];
    const slot = Math.floor((before + shares[k] / 2) / share);
    const fits = current !== null && slot === current.slot
      && tokens + weight <= limits.tokens && current.files + batch.length <= limits.files && out + written <= limits.outLimit;
    if (!fits) {
      current = { slot, files: 0, batches: [] };
      windows.push(current);
      tokens = 0;
      out = 0;
    }
    current.batches.push(batch);
    current.files += batch.length;
    tokens += weight;
    out += written;
    before += shares[k];
  });
  return windows.map((window) => window.batches);
}

// The parts of a data file a walk reads (a kind's `readChanged`, e.g. the base translation file):
// every changed line with `margin` lines around it, merged - or null when that is most of the file
// anyway. A 3,000-line `en.json` was a window of its own, read whole for the ten keys a diff
// added (2026-10-30); the facts of the script cover the rest of it (duplicate values, unused keys).
const readMargin = 6;
function readRangesOf(changedLines, lineCount, margin = readMargin) {
  const spans = [];
  for (const piece of String(changedLines || '').split(',')) {
    const m = piece.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    spans.push([Math.max(1, Number(m[1]) - margin), Math.min(lineCount || Infinity, Number(m[2] || m[1]) + margin)]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  const read = merged.reduce((sum, [from, to]) => sum + to - from + 1, 0);
  return merged.length > 0 && lineCount && read <= lineCount / 2 ? merged : null;
}

// Where a diff that only deleted lines left its gaps, as `changedLines` would spell them: the new
// file's line before and after each gap. A data file whose diff dropped keys has `changedLines`
// "" and was read whole - 2,300 lines of en.json in three pages for one removed key (2026-11-05).
// The patch may carry context lines: the new file's line number is followed through each hunk.
function deletionAnchorsOf(patch) {
  const anchors = [];
  let line = null;
  let gap = false;
  for (const text of String(patch || '').split(/\r?\n/)) {
    const header = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      // A hunk that writes nothing names the line before its gap; any other its first line.
      line = header[2] === '0' ? Number(header[1]) + 1 : Number(header[1]);
      gap = false;
      continue;
    }
    if (line === null || text.startsWith('\\')) continue;
    if (text.startsWith('-') && !text.startsWith('---')) {
      if (!gap) anchors.push(line > 1 ? `${line - 1}-${line}` : '1');
      gap = true;
    } else if (text.startsWith('+') || text.startsWith(' ')) {
      line++;
      gap = false;
    } else if (text.startsWith('diff ')) {
      line = null;
    }
  }
  return anchors.join(', ');
}

// The text those ranges hold: what the window planning weighs instead of the whole file.
function textOfRanges(text, ranges) {
  const lines = String(text).split('\n');
  return ranges.map(([from, to]) => lines.slice(from - 1, to).join('\n')).join('\n');
}

// A range open at its end (`to` null) reads to the file's end.
const rangeReads = (ranges) => ranges.map(([from, to]) => (to === null || to === undefined ? `offset ${from}` : `offset ${from}, limit ${to - from + 1}`)).join('; ');

// A Read returns at most 25,000 tokens and refuses the whole file past that - a refusal that costs
// a turn: four cross-file passes of one run began that way (2026-11-02, 33-42k tokens). Bundles of
// 60 kB were still read whole, so 45 kB a page (a line counted as the Read shows it: its number,
// and at most 2,000 characters) leaves room for what is appended after the pages were cut. Past
// 2,000 lines a Read stops on its own, so a page is shorter than that too.
const pageLimits = { chars: 45000, lines: 1800 };
// The pages a long text is read in, as `[from, to]` line ranges (the last one `[from, null]`, to
// the end), or null when one Read takes it whole.
function pagesOf(text, limits = pageLimits) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const cost = (line) => Math.min(line.length, 2000) + 8;
  let total = 0;
  for (const line of lines) total += cost(line);
  if (total <= limits.chars && lines.length <= limits.lines) return null;
  const pages = [];
  let from = 1;
  let chars = 0;
  lines.forEach((line, i) => {
    const number = i + 1;
    if (number > from && (chars + cost(line) > limits.chars || number - from >= limits.lines)) {
      pages.push([from, number - 1]);
      from = number;
      chars = 0;
    }
    chars += cost(line);
  });
  pages.push([from, null]);
  return pages;
}

// A path with the Reads that take it whole: `<path> (Read: offset 1, limit 900; offset 901)`.
const pagedRead = (file, pages) => (pages && pages.length > 1 ? `${file} (Read: ${rangeReads(pages)})` : file);

// Every Read a walk opens with: the bundle, the content and the diff of each file of a batch - the
// diff only when its bundle does not carry it (`diffInBundle`, the `## Diff` section). A
// data file read in ranges names them: one Read per range, with its offset and limit.
// A file past one Read's limit (`bundlePages`, `contentPages`, `diffPages` - pagesOf) is read in
// pages, each its own Read of the same message.
function readsOf(files) {
  return files.flatMap((file) => [
    file.bundlePath && pagedRead(file.bundlePath, file.bundlePages),
    file.contentPath && file.readRanges ? `${file.contentPath} (Read: ${rangeReads(file.readRanges)})` : file.contentPath && pagedRead(file.contentPath, file.contentPages),
    file.diffPath && !file.diffInBundle && pagedRead(file.diffPath, file.diffPages),
  ].filter(Boolean));
}

// The `## Dalej` lines of a batch's last bundle: the next batch's Reads, which ride with this
// batch's Writes, or - after the last file - the cross-file pass and its reference. The last batch
// of a window (`window` is `{ first, last }`) tells the window's walker to stop; the lines for a
// reviewer who walks the whole target alone stay under it.
function renderNext({ nextFiles = [], crossBundlePath, crossPartPath, crossBriefPath = null, window = null }) {
  const own = nextFiles.length > 0
    ? ['Z zapisem części tej partii, w tej samej odpowiedzi, przeczytaj (Read) następną:', ...readsOf(nextFiles).map((p) => `- ${p}`)]
    : [
      ...(crossBriefPath
        ? [`Ostatni plik celu. Przejście międzyplikowe robi świeży agent: z zapisem części wyślij \`doh:codereview-cross\` z promptem \`Read ${crossBriefPath} and follow it.\` i czekaj na \`${crossReplies.done}\`. Bez narzędzia Agent przeczytaj (Read) z zapisem części:`]
        : ['Ostatni plik celu. Z zapisem części przeczytaj (Read) przejście międzyplikowe:']),
      `- ${crossBundlePath}`,
      `- ${skillDir}/references/cross-file.md`,
      `Jego część: ${crossPartPath}.`,
    ];
  if (!window) return own;
  const range = window.first === window.last ? `${window.first}` : `${window.first}-${window.last}`;
  // What a walker of the window does is the brief's own last point; the rest is for a conversation
  // that walks the target itself (a window that failed), so it stays one line of Reads.
  return [
    `Koniec okna (${range}): walker okna zapisuje części tej partii i odpowiada jedną linią \`${windowReplies.done} ${range}\`, niczego więcej nie czytając.`,
    `Rozmowa, która przechodzi cel sama: ${own[0]}`,
    ...own.slice(1),
  ];
}

// FIXED IDENTIFIERS. The cross-file pass's brief, the replies its agent ends with, and the opener
// of the block its part answers the six questions and every jscpd candidate in (check-part.cjs),
// with the addresses of that block's lines.
const crossBriefName = 'cross-file.brief.md';
const crossReplies = { done: 'CROSS DONE', stopped: 'CROSS STOPPED' };
const questionsOpen = '<!-- questions:';
const questionIds = { question: 'pytanie', candidate: 'jscpd' };
const crossQuestions = 6;
// The walk's rules, for a walker whose agent definition does not carry them and for a
// conversation that walks a target itself (SKILL.md Step 3).
const walkRulesPath = `${skillDir}/references/walk.md`;

// What a window's walker reads first, from the prompt `Read <brief> and follow it`: where the
// rules of the walk are, the target's settings Step 3 and 4 name, the batches of the window with
// their parts and Reads, and how it ends. `target` the settings (`reportPath`, `htmlReportPath`,
// `workDir`, `withChecklist`, `withRuleText`, `light`, `dedupItems`, `commands`); `batches` lists
// per batch `{ number, path, partPath, reads }` of each file.
function renderWindowBrief({ index, total, target, batches }) {
  const first = batches[0][0].number;
  const lastBatch = batches[batches.length - 1];
  const last = lastBatch[lastBatch.length - 1].number;
  const range = first === last ? `${first}` : `${first}-${last}`;
  const out = [`# Window ${index} of ${total}: files ${range}`, ''];
  out.push(`You walk files ${range} of this target, batch by batch in the order below, and nothing else.`);
  out.push(`1. The rules of the walk (codeReview Step 3) and of a part (Step 4) are in your system prompt, the \`doh:codereview-walker\` definition; \`<SKILL_DIR>\` in them is ${skillDir}. A walker started without them Reads ${walkRulesPath} first, in the same response as the Reads of the first batch that still lacks a part.`);
  out.push('2. A file whose part is on disk is finished: skip it and never write it again. Walk every other batch exactly as Step 3 says; the last bundle of a batch ends with `## Dalej`, which names the Reads that ride with its Writes.');
  out.push(`3. The window ends with its last part: reply with exactly one line, \`${windowReplies.done} ${range}\`, and nothing else - no summary of findings. When a part of this window leaves an item \`NIEZWERYFIKOWANE: poza recenzją: …\`, end that line with \` ${windowReplies.gaps}\`: only then does an agent read the outside files before the cross-file pass.`);
  out.push(`4. If you cannot go on - the Write of a part is refused, or a part still fails its check after two fixes - reply with the one line \`${windowReplies.stopped} <file number>: <reason>\`. Never write a part through the shell: the conversation that sent you walks the rest.`, '');
  out.push('The `target.*` keys Step 3 and 4 name, for this target (a key missing here is false):', '', '```json', JSON.stringify(target, null, 2), '```', '');
  batches.forEach((batch, k) => {
    out.push(`## Batch ${k + 1}: ${batch.length > 1 ? `files ${batch[0].number}-${batch[batch.length - 1].number}` : `file ${batch[0].number}`}`, '');
    for (const file of batch) out.push(`- file ${file.number}: ${file.path}; part ${file.partPath}`);
    out.push('', 'Reads, in ONE message:', ...batch.flatMap((file) => file.reads).map((p) => `- ${p}`), '');
  });
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

// What the cross-file pass's own agent reads first (SKILL.md Step 3, Windows): a fresh
// conversation, so the pass is not the tail of a walk that is already deep in its context, and
// a part the check refuses until every question and candidate has its verdict.
function renderCrossBrief({ target, crossBundlePath, crossPartPath, closingPartPath = null, crossPages = null }) {
  const out = ['# Cross-file pass', ''];
  out.push('You make the cross-file pass of this target, and nothing else: every file part is on disk.');
  const read = crossPages && crossPages.length > 1
    ? `Read ${crossBundlePath} in ${crossPages.length} pages, one Read each, all in ONE message (${rangeReads(crossPages)}) - whole, it is past one Read's limit`
    : `Read ${crossBundlePath}`;
  out.push(`1. ${read}. The rules of the pass are in your system prompt, the \`doh:codereview-cross\` definition (\`<SKILL_DIR>\` in them is ${skillDir}); an agent started without them Reads ${skillDir}/references/cross-file.md and ${walkRulesPath} in the same message.`);
  out.push(`2. Follow the reference: one round of lookups, an explicit verdict for each of its six questions and each jscpd candidate in the part's \`${questionsOpen}\` block, then the part ${crossPartPath} in one Write${closingPartPath ? `, and ${closingPartPath} when the target found nothing` : ''}.`);
  out.push(`3. The assembly is not yours: once the part is written, reply with exactly one line, \`${crossReplies.done}\`, and nothing else.`);
  out.push(`4. If you cannot go on - the Write is still refused after two fixes, a file you need is missing - reply with the one line \`${crossReplies.stopped}: <reason>\`. Never write a part through the shell.`, '');
  out.push('The `target.*` keys the reference names, for this target (a key missing here is false):', '', '```json', JSON.stringify(target, null, 2), '```');
  return `${out.join('\n')}\n`;
}

// FIXED IDENTIFIERS: the brief of the agent that closes a target's open items before its cross-file
// pass (check-part.cjs `--gaps`), and its replies.
const gapsBriefName = 'gaps.brief.md';
const gapsReplies = { none: 'GAPS NONE', done: 'GAPS DONE', stopped: 'GAPS STOPPED' };

// What that agent reads first: one script lists the items the file parts left open for a file
// outside the review that the reviewed revision holds; the agent reads those files and gives the
// items a verdict, Edit by Edit, each checked by the hook as any part is.
function renderGapsBrief({ target }) {
  const command = `node "${skillDir}/scripts/check-part.cjs" --report="${target.reportPath}" --gaps`;
  const out = ['# Open items outside the review', ''];
  out.push('You close the checklist items the file parts of this target left open for a file outside the review, and nothing else. Every file part is on disk; the cross-file pass follows you.');
  out.push(`1. Run (Bash): \`${command}\`. When it prints \`${gapsReplies.none}\`, reply with exactly one line, \`${gapsReplies.done}\`, and stop.`);
  out.push('2. Otherwise, for each part it lists, Read in ONE message: the part, the file\'s bundle (`paczka:` - the text of each item stands under its address), the file\'s content (`treść:`) and every outside file it names (`czytaj`).');
  out.push('3. Give each listed item the verdict the outside file now settles, replacing its `[ ] … — NIEZWERYFIKOWANE: poza recenzją: …` line in the part with ONE Edit per part:');
  out.push('   - the outside file meets the item for this file: `[x] <address> — OK (<repository path of the outside file>)`, one line per item;');
  out.push('   - this file\'s changed lines break it: `[x] <address> <2-6 word label> — NARUSZENIE (<lines>)` and a finding in the part\'s format (references/walk.md Step 4) above its checklist block, its `**Reguła:**` naming the address;');
  // A line left as it was stays a gap of the walk in the coverage line, and names a file that
  // was read: 3 of 4 gap agents of one run read the file and changed nothing, and 4 files were
  // reported as not walked over items only the running application answers (2026-12-02).
  out.push('   - the outside file does not settle it: the line keeps `[ ]` and `NIEZWERYFIKOWANE`, and its reason now says what is still missing - `działająca aplikacja: <what only the running application shows>` or `narzędzie: <the tool not run>`. `poza recenzją: <a file you have read>` never stays.');
  out.push('   A line holding several addresses is split into one line per item. Change nothing else of a part: the hook checks every Edit, and a refused Edit names the line to fix.');
  out.push(`4. Reply with exactly one line, \`${gapsReplies.done}\`; if you cannot go on, \`${gapsReplies.stopped}: <reason>\`.`, '');
  out.push('The `target.*` keys the walk rules name, for this target:', '', '```json', JSON.stringify(target, null, 2), '```');
  return `${out.join('\n')}\n`;
}

// The files of a target by number, with the content and the diff the cross pass opens: a pass that
// follows a walk it did not make (a window's, or one a compaction cut) has no file in memory, and
// the work folder's names (`<number>-<name>`) are not guessable. A path outside the work folder
// stays whole, and starts with `/` or a drive letter (a folder-mode target reads the project's own
// files).
function renderTargetFiles(files, workDir) {
  const name = (p) => (workDir && p.startsWith(`${workDir}/`) ? p.slice(workDir.length + 1) : p);
  const rows = files.map((file, i) => {
    const places = [file.contentPath, file.diffPath].filter(Boolean).map(name);
    return `- ${i + 1} ${file.path}${file.status === 'D' ? ' (usunięty)' : ''}: ${places.length > 0 ? places.join(', ') : 'bez treści'}`;
  });
  return ['## Pliki celu', '', `Treść i diff pliku, w \`${workDir || '<katalog roboczy>'}/\`, o ile nazwa nie zaczyna się od \`/\` albo litery dysku:`, ...rows, ''];
}

// The repository-wide facts the cross-file pass can report on: a fact that names files keeps its
// line only when one of them is reviewed - the pass reports what the diff touched, and the facts
// of a four-file review were 54 kB of the project's own unused exports, keys and repeated values
// (2026-11-05). A fact that names no file (a key list, a layout rule) stays.
const factPathToken = /(?:[\w@+~.-]+\/)+[\w@+~.-]+\.[A-Za-z][\w-]*/g;
function crossInScope(cross, files, factRoot = '') {
  const reviewed = new Set();
  for (const file of files) {
    reviewed.add(file.path);
    if (factRoot && file.path.startsWith(`${factRoot}/`)) reviewed.add(file.path.slice(factRoot.length + 1));
  }
  const lines = [];
  let dropped = 0;
  for (const line of cross) {
    const named = String(line).match(factPathToken) || [];
    if (named.length === 0 || named.some((p) => reviewed.has(p) || reviewed.has(p.replace(/^\.\//, '')))) lines.push(line);
    else dropped++;
  }
  return { lines, dropped };
}

// The cross-file pass's bundle: the repository-wide facts, the files it may open, the items it
// reports under, the jscpd candidates of the whole target and where the import ledger is.
// `walked` maps an instruction id to the item numbers this run's plans walk.
// `files` are the target's files (`path`, `status`, `contentPath`, `diffPath`), `workDir` the
// folder the script filled with their contents.
// `crossPartPath` and `closingPartPath` are the parts the pass writes, `withPr` whether findings
// carry the PR fields (an HTML run). The section between `reportedStart` and `reportedEnd` is
// review-hooks.cjs's to rewrite (renderReported) when the bundle is read.
function renderCrossBundle({
  cross = [], instructions, walked, candidates = null, importLedger = null, importLedgerPages = null, factRoot = '', partial = false,
  crossPartPath = null, closingPartPath = null, withPr = true, files = [], workDir = null,
}) {
  const out = ['# Przejście międzyplikowe', ''];
  if (crossPartPath) out.push(`- część: ${crossPartPath}`);
  if (factRoot) out.push(`- ścieżki w faktach: względem \`${factRoot}/\``);
  if (partial) out.push('- fakty z części repozytorium (limit albo błąd git): brak wpisu niczego nie dowodzi');
  if (importLedger) out.push(`- księga importów: ${pagedRead(importLedger, importLedgerPages)}`);
  const scoped = files.length > 0 ? crossInScope(cross, files, factRoot) : { lines: cross, dropped: 0 };
  out.push('', '## Fakty międzyplikowe', '', ...(scoped.lines.length > 0 ? scoped.lines.map((line) => `- ${line}`) : ['- brak']));
  if (scoped.dropped > 0) out.push(`- pominięte: ${scoped.dropped} fakt(y) o plikach spoza recenzji`);
  out.push('');
  if (files.length > 0) out.push(...renderTargetFiles(files, workDir));
  out.push('## Pozycje, pod którymi przejście raportuje', '');
  for (const [id, only] of crossInstructions) {
    const instruction = instructions.get(id);
    const numbers = [...(walked.get(id) || [])].filter((n) => !only || only.includes(n)).sort((a, b) => a - b);
    if (!instruction || numbers.length === 0) continue;
    out.push(`### ${instruction.name} (\`${id}:${rulebook.formatItemSpec(numbers)}\`)`);
    if (instruction.severity) out.push(`Ważność stała: ${severityText(instruction.severity)}`);
    for (const n of numbers) {
      out.push(`- ${id}#${n}: ${instruction.items.get(n)}`);
      const extra = instruction.extras.get(n);
      if (extra && extra.severity && extra.severity !== instruction.severity) out.push(`  - ${itemPrefix.severity} ${severityText(extra.severity)}`);
    }
    out.push('');
  }
  out.push('## Kandydaci duplikacji (jscpd)', '');
  if (candidates === null) out.push('- skan się nie odbył (powód w ostrzeżeniach kontekstu)');
  else if (candidates.length === 0) out.push('- brak');
  else out.push(...renderCandidates(candidates, true, true));
  out.push('', '## Zapis części', '');
  out.push(`- Jeden Write: znaleziska przejścia, blok \`${questionsOpen}\` (zawsze) i blok \`<!-- unverified:\`, gdy lista "Otwarte w 3+ plikach" nie jest pusta; bez bloku checklisty i markera coverage.`);
  const count = (candidates || []).length;
  out.push(`- Blok questions: po jednej linii ${questionIds.question}#1-#${crossQuestions}${count ? ` i ${questionIds.candidate}#1-#${count} (każdy kandydat)` : ''} - OK z tym, co sprawdziłeś (kandydat: z powodem odrzucenia), NARUSZENIE z \`ścieżka:linie\` znaleziska tej części albo \`partNN\` części pliku, która je zgłasza, NIEZWERYFIKOWANE z powodem. Pusta część bez bloku jest odrzucana.`);
  if (closingPartPath) out.push(`- Cel bez żadnego znaleziska: jeszcze ${closingPartPath} z jedyną linią \`${render.emptyBodies[0]}\`.`);
  out.push('- Wada, którą część pliku już zgłasza (ten sam plik, adres albo jego `ta sama wada`, te same linie), nie wraca tu drugi raz.');
  out.push('', '    ## <ścieżka pliku>', '', '    🔴 **High**', '    - **Linia:** <linie w tym pliku>', '    - **Problem:** <wada i `ścieżka:linie` drugiej strony>',
    '    - **Reguła:** code-quality#<n>', '    - **Expected Result:** <poprawny stan + konkretna propozycja>');
  if (withPr) out.push('    - **PR Problem:** <English>', '    - **PR Expected:** <English>', '    - **PR Locations:** <English>');
  out.push('', `    ${questionsOpen}`,
    `    [x] ${questionIds.question}#1 — OK (<kandydaci otwarci, eksporty i wyszukiwania pytania 1>)`,
    `    [x] ${questionIds.question}#2 — OK (<krawędzie księgi importów: N/N>)`,
    `    [x] ${questionIds.question}#3 — OK (<przepływy danych, które sprawdziłeś>)`,
    `    [x] ${questionIds.question}#4 — NARUSZENIE (<ścieżka>:<linie>)`,
    `    [x] ${questionIds.question}#5 — OK (brak wystąpień)`,
    ...(count ? [
      `    [x] ${questionIds.candidate}#1 — OK (<kształt narzucony | dane równoległe | sama składnia>: <dlaczego>)`,
      `    [x] ${questionIds.candidate}#2 — NARUSZENIE (<ścieżka>:<linie> | part<NN>)`,
    ] : []),
    '    -->');
  out.push('', '    <!-- unverified:', '    [x] <adres> <etykieta> — NARUSZENIE (<ścieżka>:<linie>)', '    [x] <adres> <etykieta> — OK (<ścieżka>)',
    '    [ ] <adres> <etykieta> — NIEZWERYFIKOWANE: <narzędzie: | poza recenzją: | działająca aplikacja:> <czego zabrakło>', '    -->');
  // The live section last: the hook rewrites it before every Read, and the pages cut before it
  // (crossPagesOf) stay where they are whatever it grows to.
  out.push('', reportedStart, ...renderReported(null), reportedEnd);
  return `${fitBundle(out.join('\n'), { keepWhole: '## Pozycje, pod którymi przejście raportuje', dropOptional: false })}\n`;
}

// The cross bundle's pages: its fixed text cut like any long file, and the live section, which
// grows with every part on disk, a page of its own from its marker to the end. Null when the fixed
// text leaves the live section room enough in one Read.
function crossPagesOf(text, limits = pageLimits) {
  const lines = String(text).split('\n');
  const live = lines.indexOf(reportedStart);
  if (live < 0) return pagesOf(text, limits);
  const fixed = lines.slice(0, live).join('\n');
  if (!pagesOf(fixed, { ...limits, chars: Math.floor(limits.chars * 0.6) })) return null;
  const pages = pagesOf(fixed, limits) || [[1, null]];
  pages[pages.length - 1][1] = live;
  pages.push([live + 1, null]);
  return pages;
}

// The live section of the cross bundle. `state` is null before any part is read, or
// `{ reported: [{ path, entries: ['code-quality#1 (12-18)'] }], open: [{ address, files }] }`.
function renderReported(state) {
  const out = ['## Już zgłoszone w częściach plików', ''];
  if (!state) {
    out.push('- sekcję wypełnia hook przy odczycie tej paczki; bez niego przejrzyj części plików sam', '', `## Otwarte w ${unverifiedMinFiles}+ plikach (blok unverified)`, '', '- jak wyżej');
    return out;
  }
  if (state.reported.length === 0) out.push('- brak');
  for (const row of state.reported) out.push(`- ${row.path}: ${row.entries.join('; ')}`);
  out.push('', `## Otwarte w ${unverifiedMinFiles}+ plikach (blok unverified)`, '');
  if (state.open.length === 0) out.push('- brak - część przejścia nie ma bloku unverified');
  for (const row of state.open) out.push(`- ${row.address} (pliki: ${row.files})`);
  return out;
}

// The bundle text with its live section replaced; null when the markers are gone.
function withReported(text, state) {
  const start = text.indexOf(reportedStart);
  const end = text.indexOf(reportedEnd);
  if (start === -1 || end < start) return null;
  return `${text.slice(0, start + reportedStart.length)}\n${renderReported(state).join('\n')}\n${text.slice(end)}`;
}

// What the rulebook fixes beyond the item texts, for check-part.cjs: fixed severities by
// instruction id or item address, the addresses stating one requirement, the prepared verdicts,
// the addresses saying a file has no spec.
function rulesOf(instructions) {
  const out = { severity: {}, sameAs: {}, prepared: {}, noSpec: [], handoff: {}, companion: {}, severityInSpec: {} };
  for (const [id, instruction] of instructions) {
    if (instruction.severity) out.severity[id] = instruction.severity;
    for (const [n, extra] of instruction.extras) {
      if (extra.severity) out.severity[`${id}#${n}`] = extra.severity;
      if (extra.severityInSpec) out.severityInSpec[`${id}#${n}`] = extra.severityInSpec;
      if (extra.sameAs && extra.sameAs.length > 0) out.sameAs[`${id}#${n}`] = extra.sameAs;
      if (extra.handoff && extra.handoff.length > 0) out.handoff[`${id}#${n}`] = extra.handoff;
      if (extra.companion && extra.companion.length > 0) out.companion[`${id}#${n}`] = extra.companion;
      if (extra.unverified) out.prepared[`${id}#${n}`] = extra.unverified;
      if (extra.noSpec) out.noSpec.push(`${id}#${n}`);
    }
  }
  return out;
}

// What applies to a whole instruction, read once in Step 2: the preambles of the
// instructions this run walks. The items themselves reach the reviewer in the bundles.
function renderRulebookNotes(instructions) {
  const out = ['# Zasady ogólne instrukcji tego przebiegu', '', 'Treść każdej pozycji jest w paczce pliku (`bundlePath`); tu jest tylko to, co obowiązuje całą instrukcję.', ''];
  const withPreamble = instructions.filter((instruction) => instruction.preamble.length > 0);
  if (withPreamble.length === 0) out.push('Żadna z instrukcji tego przebiegu nie ma zasad ogólnych.', '');
  for (const instruction of withPreamble) {
    out.push(`## ${instruction.name} (\`${instruction.id}\`)`, '');
    for (const paragraph of instruction.preamble) out.push(paragraph, '');
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

// The facts.json check-part.cjs reads: per reviewed file, the bindings of bindFile, and the
// rules of rulesOf.
function factsDocument({ files, factRoot = '', partial = false, rules = null }) {
  return { version: factsVersion, factRoot, partial, files, ...(rules ? { rules } : {}) };
}

module.exports = {
  linePrefix, itemPrefix, closedEvidence, closedUntouchedEvidence, staticClean, closedStaticEvidence, staticRestNote, staticPrefix, staticLineCap, specCaps, renderSpecs, itemSeverity, narrowBinding, factsFileName, crossBundleName, notesFileName, factsVersion, crossInstructions,
  reportedStart, reportedEnd, unverifiedMinFiles, batchLimits, windowLimits, outputCost, walkOutput, crossOutput, crossInScope, windowReplies, windowBriefName, skillDir,
  crossBriefName, crossReplies, questionsOpen, questionIds, crossQuestions, walkRulesPath, bundleCaps,
  bindFile, renderBinding, renderBundle, renderCrossBundle, renderCrossBrief, renderRulebookNotes, factsDocument, fitBundle, renderSkeleton, skeletonRangeNote,
  pageLimits, pagesOf, pagedRead, crossPagesOf, gapsBriefName, gapsReplies, renderGapsBrief, diffHeading, diffInline, diffInlines,
  folderListing, planBatches, planWindows, walkTokens, readsOf, readRangesOf, deletionAnchorsOf, textOfRanges, renderNext, renderWindowBrief, renderReported, withReported, rulesOf, partPathOf, lineCountOf, severityText,
  mechanicalLimits, mechanicalClass, limitsOfClass, renderMechanical,
};
