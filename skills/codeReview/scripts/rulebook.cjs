'use strict';

// The rulebook: one JSON file per FILE KIND under `instructions/`, layered with the
// reviewed project's `.claude/doh/instructions/`. A kind names the paths it covers
// (`pattern`) and carries the whole checklist a file of that kind is walked against -
// instruction by instruction, every item keeping the `<id>#<n>` address it has in its
// instruction. A file is reviewed against the ONE kind that describes it most
// specifically (matchKind), so its plan is decided by that choice alone - except for an
// instruction that says where it applies: `appliesTo` (path patterns) and `appliesWhen`
// (what the reviewed lines hold) drop it from the plan of a file outside them (planOf).
// A project's Markdown rules (`.claude/doh/local/*.md`, loadLocalInstructions) are such
// instructions, added to every kind: measured on one monorepo (2026-10-27), a UI-wording rule
// copied into every kind made 71% of all verdicts and no finding.

const fs = require('node:fs');
const path = require('node:path');
const { factKinds, builtinAnswers, compileProbe } = require('./repo-facts.cjs');

// The address grammar every consumer shares: check-part's `reAddress`, the report's
// `reRuleAddress` and the checklist block all read an id as this.
const reInstructionId = /^[a-z0-9][a-z0-9-]*$/;
const reItemId = /^([a-z0-9][a-z0-9-]*)#([1-9]\d*)$/;
// What a later definition of an instruction may restate. `items` merges per number.
const instructionProps = ['name', 'gate', 'findings', 'preamble', 'checklistSize', 'severity', 'appliesTo', 'appliesWhen'];
// FIXED IDENTIFIERS of `appliesWhen`, each a test of the lines a file's review reports on.
// `user-text`: the lines hold text a user reads or the key that carries it - a translation file,
// a template, a translation-key-shaped string literal, a translate call, a label-like property
// with a literal value. Anything else in `appliesWhen` is a regular expression.
const reKeyLiteral = /(['"`])([A-Za-z][\w-]*(?:\.[\w-]+)+)\1/g;
const reFileName = /\.(?:[cm]?[jt]sx?|json|html?|s?css|less|svg|png|jpe?g|gif|ico|md|txt|ya?ml)$/i;
const contentGates = {
  'user-text': (filePath, text) => {
    if (/\.json$/i.test(filePath) && /(?:^|\/)(?:i18n|locales?|translations?|lang)\//.test(filePath)) return true;
    if (/\.html?$/i.test(filePath)) return /\|\s*translate\b|\bi18n\b|>[^<>{}]*\p{L}{2}[^<>]*</u.test(text) || /\b(?:placeholder|title|alt|label|aria-label|tooltip)\s*=\s*"[^"{]*\p{L}{2}/u.test(text);
    if (/\btranslate\b|\.instant\s*\(|\bmarker\s*\(|TranslateService/.test(text)) return true;
    if (/\b(?:label|title|tooltip|placeholder|message|description|header|caption|text|confirmText|cancelText)\s*:\s*(['"`])[^'"`]*\p{L}{2}/u.test(text)) return true;
    for (const m of text.matchAll(reKeyLiteral)) if (!reFileName.test(m[2])) return true;
    return false;
  },
};
// The Agent tool's effort levels a kind's `walker` may name.
const walkerEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
// The report's severity keys (render-report's ladder). A `severity` on an instruction
// or on one item fixes the one every finding naming it is reported with.
const severityLevels = ['critical', 'high', 'medium', 'low', 'missing-unit-test'];
// Rank for "the strictest of the fixed severities a finding names": Missing Unit Test
// sits off the ladder, between High and Critical, so it wins over any softer level.
const severityRank = { low: 1, medium: 2, high: 3, 'missing-unit-test': 3.5, critical: 4 };
// What a NIEZWERYFIKOWANE verdict opens its reason with (check-part), and so what an
// item's prepared `unverified` verdict must start with.
const unverifiedReasons = ['narzędzie:', 'poza recenzją:', 'działająca aplikacja:'];

// `[1,2,3,5,9,10]` -> `1-3,5,9-10`: the plan says WHICH items a file walks, not
// just how many, so a narrowed checklist stays addressable as `<id>#<n>`.
function formatItemSpec(numbers) {
  const parts = [];
  let start = null;
  let prev = null;
  for (const n of numbers) {
    if (start === null) {
      start = prev = n;
      continue;
    }
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = n;
  }
  if (start !== null) parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(',');
}

// `(a|b)` alternatives are expanded before anything else, innermost group first, so
// `<name>.component.(scss|css)` is two plain patterns and a nested group needs no
// grammar of its own.
function expandAlternations(pattern) {
  const group = pattern.match(/\(([^()]*)\)/);
  if (!group) return [pattern];
  const head = pattern.slice(0, group.index);
  const tail = pattern.slice(group.index + group[0].length);
  return [...new Set(group[1].split('|').flatMap((choice) => expandAlternations(head + choice + tail)))];
}

// One path segment: `<name>` is one or more characters of a single segment, `*` any
// run of them (none included), everything else is itself. `literal` counts those
// last characters - how much of the segment the pattern actually spells out.
function compileSegment(segment) {
  let re = '';
  let literal = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '<') {
      const close = segment.indexOf('>', i);
      if (close <= i + 1) throw new Error(`"<" without a named "<...>" placeholder in "${segment}"`);
      re += '[^/]+';
      i = close;
    } else if (ch === '*') {
      if (segment[i + 1] === '*') throw new Error(`"**" must be a whole path segment, not part of "${segment}"`);
      re += '[^/]*';
    } else if ('()|>'.includes(ch)) {
      throw new Error(`unbalanced "${ch}" in "${segment}"`);
    } else if ('{}'.includes(ch)) {
      throw new Error(`braces are not alternatives here - write (a|b) in "${segment}"`);
    } else {
      re += ch.replace(/[.+?^${}()|[\]\\]/, '\\$&');
      literal++;
    }
  }
  return { re, literal };
}

// A variant matches the END of a path (`(?:^|/)`), so a kind written for
// `src/app/...` also covers the same tree inside a workspace (`apps/web/src/app/...`).
// `baseRegex` is its file-name segment alone: the match a file keeps when it sits
// somewhere the kind does not expect - still that kind of file, reviewed as one, and
// its misplacement is one of the kind's own items.
function compileVariant(variant) {
  const segments = variant.split('/');
  if (segments.some((segment) => segment === '')) throw new Error(`empty path segment in "${variant}"`);
  const last = segments.length - 1;
  let body = '';
  let dirLiteral = 0;
  let base = null;
  segments.forEach((segment, i) => {
    if (segment === '**') {
      body += i === last ? '(?:[^/]+/)*[^/]+' : '(?:[^/]+/)*';
      return;
    }
    const compiled = compileSegment(segment);
    body += i === last ? compiled.re : `${compiled.re}/`;
    if (i === last) base = compiled;
    else dirLiteral += compiled.literal;
  });
  return {
    regex: new RegExp(`(?:^|/)${body}$`),
    baseRegex: base && last > 0 ? new RegExp(`^${base.re}$`) : null,
    baseLiteral: base ? base.literal : 0,
    dirLiteral,
  };
}

function compilePattern(pattern) {
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  if (patterns.length === 0 || patterns.some((p) => typeof p !== 'string' || p.trim() === '')) {
    throw new Error('"pattern" must be a non-empty string or a list of them');
  }
  const negated = patterns.find((p) => p.startsWith('!'));
  if (negated) throw new Error(`"${negated}" cannot exclude - a more specific kind takes the files it describes`);
  return patterns.flatMap(expandAlternations).map(compileVariant);
}

// Every `.json` under the folder in name order, so which of two clashing files wins
// never depends on the file system. The `.md` files are collected to be named: a
// project rulebook written before kinds existed is ignored, and must be told so.
function rulebookFilesUnder(dir) {
  const json = [];
  const markdown = [];
  (function walk(current) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) json.push(full);
      else if (entry.name.endsWith('.md')) markdown.push(full);
    }
  })(dir);
  return { json, markdown };
}

// What an item may carry besides its text, each checked where it is read so a typo
// warns instead of silently binding nothing: `facts` - repository fact kinds
// (repo-facts.cjs) that contradict an OK on the item; `probe` - one probe or a list,
// lines the verdict must answer; `secondQuestion` - what an OK must also answer, for
// items reviews mark OK wrongly; `answer` - the repo-facts.cjs answer to that question
// (`builtinAnswers`), printed per file; `severity` - the fixed severity of its findings;
// `sameAs` - items one defect breaks together, reported as ONE finding naming both;
// `unverified` - the prepared NIEZWERYFIKOWANE reason of an item no review can check
// from the files (the test order, a green spec run); `noSpec` - the item says its file has
// no spec at all, so its finding contradicts test-coverage findings on that file;
// `subject` - one regular expression or a list (case-insensitive) finding the construct the item
// is about: a file none of them matches has nothing the item can bite on, and the script closes
// it as `OK (brak wystąpień)` (subjectAbsent) - only for an item whose subject's absence IS
// compliance; `handoff` - items a clean verdict of this one may name, because the item gives
// that part of its subject to them (code-quality#1 hands test data to unit-tests#12);
// `companion` - items of a template's class file whose finding on the same names is this
// template item's defect seen from the class (check-part.cjs foldFindings joins the two);
// `okEvidence` - what an OK of the item cites, printed under it in the bundle;
// `severityInSpec` - the fixed severity of its findings in a spec file, over `severity`.
function readItemExtras(item, address, where, warnings) {
  const extras = {};
  if (item.facts !== undefined) {
    const kinds = Array.isArray(item.facts) ? item.facts : [];
    const unknown = kinds.filter((kind) => !factKinds.includes(kind));
    if (!Array.isArray(item.facts) || unknown.length > 0) {
      warnings.push(`${where}: ${address} "facts" ${JSON.stringify(Array.isArray(item.facts) ? unknown : item.facts)} names no known fact kind - ignored.`);
    }
    const known = kinds.filter((kind) => factKinds.includes(kind));
    if (known.length > 0) extras.facts = known;
  }
  if (item.probe !== undefined) {
    const probes = [];
    for (const spec of [].concat(item.probe)) {
      try {
        probes.push(compileProbe(spec));
      } catch (err) {
        warnings.push(`${where}: ${address} probe ${JSON.stringify(spec)} - ${err.message}; ignored.`);
      }
    }
    if (probes.length > 0) extras.probes = probes;
  }
  if (item.secondQuestion !== undefined) {
    if (typeof item.secondQuestion === 'string' && item.secondQuestion.trim() !== '') extras.secondQuestion = item.secondQuestion.trim();
    else warnings.push(`${where}: ${address} "secondQuestion" is not a text - ignored.`);
  }
  if (item.answer !== undefined) {
    if (builtinAnswers.includes(item.answer)) extras.answer = item.answer;
    else warnings.push(`${where}: ${address} "answer" ${JSON.stringify(item.answer)} is not one of ${builtinAnswers.join(', ')} - ignored.`);
  }
  if (item.severity !== undefined) {
    if (severityLevels.includes(item.severity)) extras.severity = item.severity;
    else warnings.push(`${where}: ${address} "severity" ${JSON.stringify(item.severity)} is not one of ${severityLevels.join(', ')} - ignored.`);
  }
  if (item.sameAs !== undefined) {
    const targets = Array.isArray(item.sameAs) ? item.sameAs : [];
    const bad = targets.filter((target) => typeof target !== 'string' || !reItemId.test(target) || target === address);
    if (!Array.isArray(item.sameAs) || bad.length > 0) {
      warnings.push(`${where}: ${address} "sameAs" ${JSON.stringify(Array.isArray(item.sameAs) ? bad : item.sameAs)} names no other item address - ignored.`);
    }
    const good = [...new Set(targets.filter((target) => !bad.includes(target)))];
    if (good.length > 0) extras.sameAs = good;
  }
  if (item.unverified !== undefined) {
    const reason = typeof item.unverified === 'string' ? item.unverified.trim() : '';
    if (unverifiedReasons.some((prefix) => reason.startsWith(prefix) && reason.length > prefix.length + 1)) extras.unverified = reason;
    else warnings.push(`${where}: ${address} "unverified" ${JSON.stringify(item.unverified)} is not "${unverifiedReasons.join('" / "')}" with a reason - ignored.`);
  }
  if (item.noSpec !== undefined) {
    if (item.noSpec === true) extras.noSpec = true;
    else warnings.push(`${where}: ${address} "noSpec" ${JSON.stringify(item.noSpec)} is not true - ignored.`);
  }
  if (item.subject !== undefined) {
    const list = [].concat(item.subject);
    const bad = list.filter((pattern) => {
      if (typeof pattern !== 'string' || pattern.trim() === '') return true;
      try {
        new RegExp(pattern, 'iu');
        return false;
      } catch {
        return true;
      }
    });
    if (list.length === 0 || bad.length > 0) warnings.push(`${where}: ${address} "subject" ${JSON.stringify(list.length ? bad : item.subject)} is not a regular expression - ignored, the walker walks the item.`);
    else extras.subject = list;
  }
  if (item.handoff !== undefined) {
    const targets = Array.isArray(item.handoff) ? item.handoff : [];
    const bad = targets.filter((target) => typeof target !== 'string' || !reItemId.test(target) || target === address);
    if (!Array.isArray(item.handoff) || bad.length > 0) {
      warnings.push(`${where}: ${address} "handoff" ${JSON.stringify(Array.isArray(item.handoff) ? bad : item.handoff)} names no other item address - ignored.`);
    }
    const good = [...new Set(targets.filter((target) => !bad.includes(target)))];
    if (good.length > 0) extras.handoff = good;
  }
  if (item.companion !== undefined) {
    const targets = Array.isArray(item.companion) ? item.companion : [];
    const bad = targets.filter((target) => typeof target !== 'string' || !reItemId.test(target) || target === address);
    if (!Array.isArray(item.companion) || bad.length > 0) {
      warnings.push(`${where}: ${address} "companion" ${JSON.stringify(Array.isArray(item.companion) ? bad : item.companion)} names no other item address - ignored.`);
    }
    const good = [...new Set(targets.filter((target) => !bad.includes(target)))];
    if (good.length > 0) extras.companion = good;
  }
  if (item.okEvidence !== undefined) {
    if (typeof item.okEvidence === 'string' && item.okEvidence.trim() !== '') extras.okEvidence = item.okEvidence.trim();
    else warnings.push(`${where}: ${address} "okEvidence" is not a text - ignored.`);
  }
  if (item.severityInSpec !== undefined) {
    if (severityLevels.includes(item.severityInSpec)) extras.severityInSpec = item.severityInSpec;
    else warnings.push(`${where}: ${address} "severityInSpec" ${JSON.stringify(item.severityInSpec)} is not one of ${severityLevels.join(', ')} - ignored.`);
  }
  return Object.keys(extras).length > 0 ? extras : null;
}

// A spec file: what `severityInSpec` applies to.
const reSpecFile = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;

// Whether an item's `subject` finds nothing in `text`, the file's whole reviewed content: true only
// for an item that declares one and a file with content to search (a deleted or binary file has
// none, and keeps the item for the walker).
const subjectCache = new Map();
function subjectAbsent(extra, text) {
  if (!extra || !extra.subject || typeof text !== 'string') return false;
  return !extra.subject.some((pattern) => {
    if (!subjectCache.has(pattern)) subjectCache.set(pattern, new RegExp(pattern, 'iu'));
    return subjectCache.get(pattern).test(text);
  });
}

// `appliesTo`: path patterns in the kinds' own grammar, matched against the whole path;
// `appliesWhen`: contentGates names or regular expressions. A typo warns and drops the scope,
// so the instruction applies everywhere rather than nowhere.
function readScope(entry, where, warnings) {
  const out = {};
  if (entry.appliesTo !== undefined) {
    const list = [].concat(entry.appliesTo);
    try {
      compilePattern(list);
      out.appliesTo = list.map(String);
    } catch (err) {
      warnings.push(`${where}: "${entry.id}" appliesTo ${JSON.stringify(entry.appliesTo)} - ${err.message}; ignored, the instruction applies to every file of its kinds.`);
    }
  }
  if (entry.appliesWhen !== undefined) {
    const list = [].concat(entry.appliesWhen);
    const bad = list.filter((gate) => {
      if (typeof gate !== 'string' || gate.trim() === '') return true;
      if (contentGates[gate]) return false;
      try {
        new RegExp(gate, 'u');
        return false;
      } catch {
        return true;
      }
    });
    if (bad.length) warnings.push(`${where}: "${entry.id}" appliesWhen ${JSON.stringify(bad)} - neither ${Object.keys(contentGates).join(', ')} nor a regular expression; ignored.`);
    else out.appliesWhen = list;
  }
  return out;
}

// An instruction under an old id a project renamed: read as the new one, items and all.
function renamed(entry, id) {
  const from = `${entry.id}#`;
  return {
    ...entry,
    id,
    items: (Array.isArray(entry.items) ? entry.items : []).map((item) => (
      item && typeof item.id === 'string' && item.id.startsWith(from) ? { ...item, id: `${id}#${item.id.slice(from.length)}` } : item)),
  };
}

// One instruction as a kind file carries it, validated. Items keep only what can be
// addressed: an id of this instruction with a number, and a text - plus their extras.
// `aliases` maps an old instruction id to the one it is read as.
function readInstruction(raw, where, warnings, aliases = new Map()) {
  const entry = raw && typeof raw.id === 'string' && aliases.has(raw.id) ? renamed(raw, aliases.get(raw.id)) : raw;
  if (!entry || typeof entry.id !== 'string' || !reInstructionId.test(entry.id)) {
    warnings.push(`${where}: instruction id ${JSON.stringify(entry && entry.id)} is not a lowercase \`a-z0-9-\` name - the instruction is skipped.`);
    return null;
  }
  const items = new Map();
  const extras = new Map();
  for (const item of Array.isArray(entry.items) ? entry.items : []) {
    const m = String(item && item.id).match(reItemId);
    if (!m || m[1] !== entry.id || typeof item.text !== 'string' || item.text.trim() === '') {
      warnings.push(`${where}: item ${JSON.stringify(item && item.id)} is not an \`${entry.id}#<n>\` id with a text - skipped.`);
      continue;
    }
    const n = Number(m[2]);
    if (items.has(n)) {
      warnings.push(`${where}: item ${entry.id}#${n} is listed twice - the first one is kept.`);
      continue;
    }
    items.set(n, item.text);
    const extra = readItemExtras(item, item.id, where, warnings);
    if (extra) extras.set(n, extra);
  }
  const numbers = [...items.keys()].sort((a, b) => a - b);
  if (entry.selectedItems !== undefined && formatItemSpec(numbers) !== String(entry.selectedItems)) {
    warnings.push(`${where}: "${entry.id}" declares selectedItems ${entry.selectedItems} but lists ${formatItemSpec(numbers) || 'no item'}.`);
  }
  if (Number.isInteger(entry.checklistSize) && numbers.some((n) => n > entry.checklistSize)) {
    warnings.push(`${where}: "${entry.id}" lists an item beyond its checklistSize ${entry.checklistSize}.`);
  }
  if (entry.findings !== undefined && entry.findings !== 'per-file') {
    warnings.push(`${where}: "${entry.id}" declares findings ${JSON.stringify(entry.findings)} - only "per-file" exists, so it is ignored.`);
  }
  if (entry.severity !== undefined && !severityLevels.includes(entry.severity)) {
    warnings.push(`${where}: "${entry.id}" declares severity ${JSON.stringify(entry.severity)} - not one of ${severityLevels.join(', ')}, so it is ignored.`);
  }
  const props = {};
  const scope = readScope(entry, where, warnings);
  for (const prop of instructionProps) {
    if (entry[prop] === undefined) continue;
    if (prop === 'findings' && entry.findings !== 'per-file') continue;
    if (prop === 'severity' && !severityLevels.includes(entry.severity)) continue;
    if (prop === 'appliesTo' || prop === 'appliesWhen') {
      if (scope[prop]) props[prop] = scope[prop];
      continue;
    }
    props[prop] = prop === 'preamble' ? [].concat(entry.preamble).map(String) : entry[prop];
  }
  return { id: entry.id, props, items, extras, numbers };
}

// A kind's `walker`: the model and effort a window made only of its files is walked with (the
// Agent tool's `model` and `effort`), for kinds whose files need no deep reasoning.
function readWalker(raw, where, warnings) {
  if (raw === undefined) return null;
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw)
    && (raw.model === undefined || (typeof raw.model === 'string' && /^[A-Za-z0-9][\w.[\]-]{0,63}$/.test(raw.model)))
    && (raw.effort === undefined || walkerEfforts.includes(raw.effort));
  if (!ok || (raw.model === undefined && raw.effort === undefined)) {
    warnings.push(`${where}: "walker" ${JSON.stringify(raw)} is not { "model": "<Agent model>", "effort": "${walkerEfforts.join('|')}" } - ignored.`);
    return null;
  }
  return { ...(raw.model ? { model: raw.model } : {}), ...(raw.effort ? { effort: raw.effort } : {}) };
}

// The front matter of a Markdown rule: `key: value`, or `key:` over `- item` lines; a ` #` starts
// a comment, as in YAML.
function frontMatterFields(text) {
  const fields = {};
  let list = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '');
    const item = line.match(/^\s*-\s*(.*?)\s*$/);
    if (item && list) {
      list.push(item[1].replace(/^(["'])(.*)\1$/, '$2'));
      continue;
    }
    const m = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^(["'])(.*)\1$/, '$2');
    if (value === '') {
      list = [];
      fields[m[1]] = list;
    } else {
      list = null;
      fields[m[1]] = /^\[.*\]$/.test(value)
        ? value.slice(1, -1).split(',').map((v) => v.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean)
        : value;
    }
  }
  return fields;
}

// One Markdown rule as an instruction entry. The checklist is every bullet under a `##`
// section whose heading says checklist or conventions, numbered in order and prefixed with its
// section (`[Labels] ...`); every other paragraph of those sections, and the text before the
// first, is the preamble; other sections (screenshots, reference material) stay in the file.
// The same reading as the project-side generator this replaces, so an item keeps its number.
function parseLocalMarkdown(text, fallbackId) {
  const source = String(text).replace(/\r\n/g, '\n');
  const fm = source.match(/^---\n([\s\S]*?)\n---\n/);
  if (!fm) return null;
  const fields = frontMatterFields(fm[1]);
  const preamble = [];
  const items = [];
  const sections = [];
  let paragraph = [];
  let section = null;
  let subsection = null;
  let inTable = false;
  const flush = () => {
    if (paragraph.length) preamble.push(paragraph.join('\n'));
    paragraph = [];
  };
  for (const line of source.slice(fm[0].length).split('\n')) {
    const h2 = line.match(/^## (.+)$/);
    const h3 = line.match(/^### (.+)$/);
    if (h2) {
      flush();
      section = h2[1].trim();
      subsection = null;
      continue;
    }
    if (h3) {
      flush();
      subsection = h3[1].trim();
      continue;
    }
    if (section && !/checklist|conventions/i.test(section)) continue;
    const bullet = line.match(/^- (.+)$/);
    if (section && bullet) {
      flush();
      items.push(`[${subsection || section}] ${bullet[1].trim()}`);
      sections.push(subsection || section);
      continue;
    }
    if (/^\|/.test(line)) {
      inTable = true;
      paragraph.push(line);
      continue;
    }
    if (inTable && line.trim() === '') inTable = false;
    if (line.trim() === '') flush();
    else {
      if (paragraph.length === 0 && section && !inTable) paragraph.push(`**${subsection || section}**`);
      paragraph.push(line);
    }
  }
  flush();
  const id = typeof fields.id === 'string' && fields.id ? fields.id : fallbackId;
  // `item-severity` and `same-as` are lists of `<item number>: <value>`: what a kind file says in
  // an item's `severity` and `sameAs`. readItemExtras validates the values, as for a kind file;
  // an entry that names no item of this rule is reported here.
  const extras = items.map(() => ({}));
  const problems = [];
  const perItem = (key, prop, value) => {
    for (const entry of [].concat(fields[key] || [])) {
      const m = String(entry).match(/^(\d+)\s*:\s*(.+)$/);
      if (!m) {
        problems.push(`${key} ${JSON.stringify(entry)} is not "<item number>: <value>" - ignored.`);
        continue;
      }
      const n = Number(m[1]);
      if (n < 1 || n > items.length) {
        problems.push(`${key} ${JSON.stringify(entry)} names no item of this rule (it has ${items.length}) - ignored.`);
        continue;
      }
      extras[n - 1][prop] = value(m[2].trim());
    }
  };
  perItem('item-severity', 'severity', (v) => v);
  perItem('same-as', 'sameAs', (v) => v.split(',').map((address) => address.trim()).filter(Boolean));
  // `item-subject` (`<n>: <regex>`) and `section-subject` (`<heading>: <regex>`, every item under that
  // `##`/`###` heading): what a kind file says in an item's `subject` - a file none of them matches
  // has nothing the item can bite on, and the script closes it. A 90-item wording rule was 2,429 of
  // a run's 12,727 verdicts, every one `brak wystąpień`, and one finding (2026-11-12).
  perItem('item-subject', 'subject', (v) => v);
  for (const entry of [].concat(fields['section-subject'] || [])) {
    const m = String(entry).match(/^(.+?):\s+(\S.*)$/);
    const heading = m ? m[1].trim().toLowerCase() : null;
    const hits = heading ? sections.map((s, i) => (String(s).toLowerCase() === heading ? i : -1)).filter((i) => i >= 0) : [];
    if (hits.length === 0) {
      problems.push(`section-subject ${JSON.stringify(entry)} ${m ? 'names no heading of this rule\'s checklist' : 'is not "<heading>: <regex>"'} - ignored.`);
      continue;
    }
    for (const i of hits) if (!extras[i].subject) extras[i].subject = m[2].trim();
  }
  return {
    entry: {
      id,
      name: typeof fields.name === 'string' && fields.name ? fields.name : id,
      preamble,
      checklistSize: items.length,
      items: items.map((itemText, i) => ({ id: `${id}#${i + 1}`, text: itemText, ...extras[i] })),
      ...(fields['applies-to'] !== undefined ? { appliesTo: [].concat(fields['applies-to']) } : {}),
      ...(fields['applies-when'] !== undefined ? { appliesWhen: [].concat(fields['applies-when']) } : {}),
      ...(typeof fields.severity === 'string' && fields.severity ? { severity: fields.severity } : {}),
    },
    aliases: [].concat(fields.aliases || []).map(String).filter(Boolean),
    problems,
  };
}

// The project's Markdown rules: every `.md` of `dir` (`.claude/doh/local/`) is one instruction
// that every kind walks where its `applies-to` and `applies-when` let it. Its id is the front
// matter's `id`, else the file name; `aliases` are ids it was known by before, so a kind or a
// report still naming the old one reads as this one.
// `shared`: a folder the project names itself (`localRules` of `.claude/doh/codeReview.json`) -
// its instruction files serve other tools too, so a file that is no rule file (no front matter,
// no checklist) is passed over without a warning.
function loadLocalInstructions(dir, warnings = [], { shared = false, label = 'local' } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.md') && !/^readme\.md$/i.test(name)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    let parsed = null;
    try {
      parsed = parseLocalMarkdown(fs.readFileSync(path.join(dir, name), 'utf8'), path.basename(name, '.md').toLowerCase().replace(/[^a-z0-9-]+/g, '-'));
    } catch {}
    if (!parsed) {
      if (!shared) warnings.push(`${label}/${name}: no front matter (--- name / applies-to ---) - skipped.`);
      continue;
    }
    if (parsed.entry.items.length === 0) {
      if (!shared) warnings.push(`${label}/${name}: no checklist item (bullets under a "## ...checklist..." or "## ...conventions..." section) - skipped.`);
      continue;
    }
    for (const problem of parsed.problems) warnings.push(`${label}/${name}: ${problem}`);
    const aliases = parsed.aliases.filter((alias) => reInstructionId.test(alias) && alias !== parsed.entry.id);
    out.push({ ...parsed, aliases, file: path.join(dir, name), where: `${label}/${name}` });
  }
  return out;
}

// The project's own folders of rule files, beside `.claude/doh/local/`: `.claude/doh/codeReview.json`
// `{ "localRules": ["<folder relative to the project>", ...] }`. A project that keeps its
// conventions in one place for every tool (`.claude/instructions/...`) copied them into
// `.claude/doh/local/`, and the copies went stale. A folder outside the project, or one that is
// missing, is named in a warning and skipped.
function projectRuleDirs(project, warnings = []) {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(path.join(project, '.claude', 'doh', 'codeReview.json'), 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') warnings.push(`.claude/doh/codeReview.json: ${(err && err.message) || err} - ignored.`);
    return [];
  }
  const out = [];
  for (const entry of Array.isArray(config && config.localRules) ? config.localRules : []) {
    const dir = path.resolve(project, String(entry));
    const rel = path.relative(project, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) warnings.push(`.claude/doh/codeReview.json: localRules "${entry}" is not a folder inside the project - skipped.`);
    else if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) warnings.push(`.claude/doh/codeReview.json: localRules "${entry}" does not exist - skipped.`);
    else out.push({ dir, label: rel.replace(/\\/g, '/') });
  }
  return out;
}

// One layer's view of an instruction, gathered from every kind that carries it. The
// generator writes one dictionary into all of them, so two kinds of one layer
// disagreeing is an edit that reached one copy only: reported, the first one kept.
// An item's extras travel with its text - one edit, one copy.
function absorbInstruction(defs, instruction, where, warnings) {
  let def = defs.get(instruction.id);
  if (!def) {
    def = { props: {}, items: new Map(), extras: new Map(), from: where };
    defs.set(instruction.id, def);
  }
  for (const [prop, value] of Object.entries(instruction.props)) {
    if (def.props[prop] === undefined) def.props[prop] = value;
    else if (JSON.stringify(def.props[prop]) !== JSON.stringify(value)) {
      warnings.push(`${where}: "${instruction.id}" ${prop} differs from ${def.from} - the one in ${def.from} is kept.`);
    }
  }
  for (const [n, text] of instruction.items) {
    const extra = instruction.extras.get(n) || null;
    if (!def.items.has(n)) {
      def.items.set(n, text);
      if (extra) def.extras.set(n, extra);
    } else if (def.items.get(n) !== text) {
      warnings.push(`${where}: ${instruction.id}#${n} differs from ${def.from} - the one in ${def.from} is kept.`);
    } else if (JSON.stringify(def.extras.get(n) || null) !== JSON.stringify(extra)) {
      warnings.push(`${where}: ${instruction.id}#${n} extras (facts, probe, secondQuestion, answer, severity, sameAs, unverified, noSpec, subject, handoff, companion, okEvidence, severityInSpec) differ from ${def.from} - the ones in ${def.from} are kept.`);
    }
  }
}

// `dirs` is the layered list, lowest priority first: the skill's `instructions/`,
// then the project's `.claude/doh/instructions/` (null or a missing folder = no layer).
// A project kind of the same name REPLACES the skill's kind - its pattern and plan
// with it, its `walker` only when it states one - and every other project kind is one more. An
// instruction a project kind restates overrides, for every kind, only what it restates: its
// name, gate, findings, preamble, size or scope, and the texts of the item numbers it lists.
// `localDir` (`.claude/doh/local/`) adds the project's Markdown rules on top of both.
// `staticMaps`: the static-map files (or map objects), lowest priority first; default: one
// beside each layer of `dirs` (defaultStaticMaps).
function loadRulebook(dirs, { localDir = null, sharedDirs = [], staticMaps = undefined } = {}) {
  const warnings = [];
  const kindsByName = new Map();
  const layerDefs = [];
  const locals = localDir ? loadLocalInstructions(localDir, warnings) : [];
  // `.claude/doh/local/` wins an id both hold: the project's own copy for doh is the deliberate one.
  for (const shared of sharedDirs) {
    for (const rule of loadLocalInstructions(shared.dir, warnings, { shared: true, label: shared.label })) {
      const clash = locals.find((local) => local.entry.id === rule.entry.id);
      if (clash) warnings.push(`${rule.where}: "${rule.entry.id}" is also ${clash.where} - that one is kept.`);
      else locals.push(rule);
    }
  }
  const aliases = new Map(locals.flatMap((local) => local.aliases.map((alias) => [alias, local.entry.id])));
  (Array.isArray(dirs) ? dirs : [dirs]).forEach((dir, layer) => {
    if (!dir) return;
    const { json, markdown } = rulebookFilesUnder(dir);
    if (layer > 0 && markdown.length > 0) {
      const shown = markdown.slice(0, 5).map((f) => path.relative(dir, f).split(path.sep).join('/')).join(', ');
      const rest = markdown.length > 5 ? `, (+${markdown.length - 5} more)` : '';
      warnings.push(`${dir} holds Markdown instructions (${shown}${rest}) - the rulebook is JSON file kinds now, so they are ignored.`);
    }
    const defs = new Map();
    layerDefs.push(defs);
    const seen = new Map();
    for (const file of json) {
      const where = path.relative(dir, file).split(path.sep).join('/');
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        warnings.push(`${where}: not valid JSON (${(err && err.message) || err}) - skipped.`);
        continue;
      }
      if (!raw || typeof raw.kind !== 'string' || raw.kind.trim() === '') {
        warnings.push(`${where}: no "kind" name - skipped.`);
        continue;
      }
      if (seen.has(raw.kind)) {
        warnings.push(`${where}: kind "${raw.kind}" is already defined by ${seen.get(raw.kind)} - the first one is kept.`);
        continue;
      }
      let variants;
      try {
        variants = compilePattern(raw.pattern);
      } catch (err) {
        warnings.push(`${where}: invalid pattern ${JSON.stringify(raw.pattern)} (${err.message}) - kind "${raw.kind}" is skipped.`);
        continue;
      }
      seen.set(raw.kind, where);
      const plan = [];
      const warnedBefore = warnings.length;
      for (const entry of Array.isArray(raw.instructions) ? raw.instructions : []) {
        const instruction = readInstruction(entry, where, warnings, aliases);
        if (!instruction) continue;
        if (plan.some((step) => step.id === instruction.id)) {
          warnings.push(`${where}: "${instruction.id}" appears twice in kind "${raw.kind}" - the first one is kept.`);
          continue;
        }
        absorbInstruction(defs, instruction, where, warnings);
        if (instruction.numbers.length > 0) plan.push({ id: instruction.id, numbers: instruction.numbers });
      }
      const itemCount = plan.reduce((n, step) => n + step.numbers.length, 0);
      if (raw.itemCount !== undefined && raw.itemCount !== itemCount) {
        warnings.push(`${where}: kind "${raw.kind}" declares itemCount ${raw.itemCount} but lists ${itemCount} items.`);
      }
      const replaced = kindsByName.get(raw.kind);
      // A project kind with a skill kind's name and a fact kind this version lacks is, in practice,
      // a copy of an older version's kind: it keeps replacing every later fix of the skill's.
      if (layer > 0 && replaced && warnings.slice(warnedBefore).some((w) => w.includes('names no known fact kind'))) {
        warnings.push(`${where}: kind "${raw.kind}" replaces the skill's kind of the same name and names fact kinds this doh version does not have - it looks like a copy of an older version's kind. Delete it (a project rule that only adds to every kind belongs in .claude/doh/local/*.md) or copy the current one.`);
      }
      const walker = raw.walker === undefined && replaced ? replaced.walker : readWalker(raw.walker, where, warnings);
      // `readChanged`: a data file (the base translation file) whose walk reads the lines its diff
      // changed, with a margin, instead of the whole file (review-bundle.cjs readRangesOf).
      if (raw.readChanged !== undefined && typeof raw.readChanged !== 'boolean') warnings.push(`${where}: kind "${raw.kind}" readChanged ${JSON.stringify(raw.readChanged)} is not true or false - ignored.`);
      const readChanged = raw.readChanged === undefined && replaced ? !!replaced.readChanged : raw.readChanged === true;
      kindsByName.set(raw.kind, {
        name: raw.kind,
        pattern: raw.pattern,
        role: typeof raw.role === 'string' ? raw.role : '',
        notes: Array.isArray(raw.notes) ? raw.notes.map(String) : [],
        exactLocation: raw.exactLocation === true,
        variants,
        plan,
        itemCount,
        walker,
        readChanged,
        file,
        layer,
      });
    }
  });

  // The Markdown rules: one layer above both, and a step of every kind that lacks it (a kind
  // copied with the rule already appended keeps its own step, now scoped like the rule).
  if (locals.length > 0) {
    const defs = new Map();
    layerDefs.push(defs);
    for (const local of locals) {
      const instruction = readInstruction(local.entry, local.where, warnings);
      if (!instruction || instruction.numbers.length === 0) continue;
      absorbInstruction(defs, instruction, local.where, warnings);
      for (const kind of kindsByName.values()) {
        if (kind.plan.some((step) => step.id === instruction.id)) continue;
        kind.plan.push({ id: instruction.id, numbers: instruction.numbers });
        kind.itemCount += instruction.numbers.length;
      }
    }
  }

  // A layer restating an item replaces it whole: a probe written for the skill's text
  // need not fit the project's.
  const instructions = new Map();
  for (const defs of layerDefs) {
    for (const [id, def] of defs) {
      const merged = instructions.get(id) || { props: {}, items: new Map(), extras: new Map() };
      Object.assign(merged.props, def.props);
      for (const [n, text] of def.items) {
        merged.items.set(n, text);
        if (def.extras.has(n)) merged.extras.set(n, def.extras.get(n));
        else merged.extras.delete(n);
      }
      instructions.set(id, merged);
    }
  }
  for (const [id, { props, items, extras }] of instructions) {
    instructions.set(id, {
      id,
      name: typeof props.name === 'string' && props.name.trim() ? props.name : id,
      gate: typeof props.gate === 'string' && props.gate.trim() ? props.gate : null,
      findings: props.findings || null,
      preamble: props.preamble || [],
      severity: props.severity || null,
      size: Number.isInteger(props.checklistSize) ? props.checklistSize : Math.max(0, ...items.keys()),
      scope: compileScope(props),
      items,
      extras,
    });
  }
  // A local rule cannot edit the skill's kind files, so the item its `same-as` names is given
  // the link back here - in the run's rulebook only.
  for (const local of locals) {
    const own = instructions.get(local.entry.id);
    if (!own) continue;
    for (const [n, extra] of own.extras) {
      for (const target of extra.sameAs || []) {
        const [, otherId, otherN] = target.match(reItemId);
        const other = instructions.get(otherId);
        if (!other || !other.items.has(Number(otherN))) continue;
        const back = other.extras.get(Number(otherN)) || {};
        if (!(back.sameAs || []).includes(`${own.id}#${n}`)) other.extras.set(Number(otherN), { ...back, sameAs: [...(back.sameAs || []), `${own.id}#${n}`] });
      }
    }
  }
  // A pair is one defect seen from two instructions, so each side names the other:
  // a one-sided or dangling `sameAs` is an edit that reached one side only.
  for (const [id, ins] of instructions) {
    for (const [n, extra] of ins.extras) {
      for (const target of extra.sameAs || []) {
        const [, otherId, otherN] = target.match(reItemId);
        const other = instructions.get(otherId);
        if (!other || !other.items.has(Number(otherN))) {
          warnings.push(`${id}#${n} "sameAs" names ${target}, which no kind carries.`);
          continue;
        }
        const back = other.extras.get(Number(otherN));
        if (!back || !(back.sameAs || []).includes(`${id}#${n}`)) warnings.push(`${id}#${n} "sameAs" names ${target}, which does not name it back.`);
      }
      for (const field of ['handoff', 'companion']) {
        for (const target of extra[field] || []) {
          const [, otherId, otherN] = target.match(reItemId);
          const other = instructions.get(otherId);
          if (!other || !other.items.has(Number(otherN))) warnings.push(`${id}#${n} "${field}" names ${target}, which no kind carries.`);
        }
      }
    }
  }
  const kinds = [...kindsByName.values()];
  applyStaticMap(loadStaticMap(staticMaps === undefined ? defaultStaticMaps(dirs) : staticMaps, warnings), instructions, kinds, warnings);
  return { kinds, instructions, warnings };
}

// An instruction's validated `appliesTo` and `appliesWhen` as tests, null when it has neither.
function compileScope(props) {
  const paths = props.appliesTo ? compilePattern(props.appliesTo) : null;
  const when = props.appliesWhen
    ? props.appliesWhen.map((gate) => (contentGates[gate] ? contentGates[gate] : ((re) => (_, text) => re.test(text))(new RegExp(gate, 'u'))))
    : null;
  return paths || when ? { paths, when, appliesTo: props.appliesTo || null, appliesWhen: props.appliesWhen || null } : null;
}

// Whether `instruction` applies to the file at `relPath` whose reviewed lines are `text` (null
// when it has none to read: deleted, binary): every path pattern is matched against the whole
// path, and a content test needs the text.
function appliesTo(instruction, relPath, text) {
  const scope = instruction && instruction.scope;
  if (!scope) return true;
  const normalized = String(relPath).replace(/\\/g, '/');
  if (scope.paths && !scope.paths.some((variant) => variant.regex.test(normalized))) return false;
  if (scope.when) return typeof text === 'string' && scope.when.some((test) => test(normalized, text));
  return true;
}

// The kind a file is walked as, without the instructions that do not apply to it: the kind itself
// when every step applies, else a copy with the shorter plan and `skipped`, the ids left out.
function planOf(kind, relPath, text, instructions) {
  if (!kind) return kind;
  const plan = kind.plan.filter((step) => appliesTo(instructions.get(step.id), relPath, text));
  if (plan.length === kind.plan.length) return kind;
  const skipped = kind.plan.filter((step) => !plan.includes(step)).map((step) => step.id);
  return { ...kind, plan, itemCount: plan.reduce((n, step) => n + step.numbers.length, 0), skipped };
}

// The severity every finding naming `<id>#<n>` is reported with, or null when the
// reviewer decides it: the item's own, else its instruction's.
function fixedSeverity(instruction, n) {
  if (!instruction) return null;
  const extra = instruction.extras && instruction.extras.get(n);
  return (extra && extra.severity) || instruction.severity || null;
}

// The rulebook a --light run walks: every plan keeps only the items whose fixed
// severity is not low, and a step left with no item goes. A kind that loses nothing
// stays the same object; `dropped` lists the addresses left out, each once.
function lightRulebook(rules) {
  const dropped = new Set();
  const kinds = rules.kinds.map((kind) => {
    const plan = [];
    for (const step of kind.plan) {
      const instruction = rules.instructions.get(step.id);
      const numbers = step.numbers.filter((n) => fixedSeverity(instruction, n) !== 'low');
      for (const n of step.numbers) if (!numbers.includes(n)) dropped.add(`${step.id}#${n}`);
      if (numbers.length > 0) plan.push(numbers.length === step.numbers.length ? step : { ...step, numbers });
    }
    const itemCount = plan.reduce((n, step) => n + step.numbers.length, 0);
    return itemCount === kind.itemCount ? kind : { ...kind, plan, itemCount };
  });
  return { rules: { ...rules, kinds }, dropped: [...dropped] };
}

function compareScores(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// How specifically a kind describes a path, as a tuple compared left to right: the
// literal characters of its file-name segment (`<name>.component.html` beats `*.html`
// wherever both match), then whether the whole path matched rather than the file
// name alone, then the literal characters of its folders. null = not this kind.
function scoreOf(kind, normalized) {
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  let best = null;
  for (const variant of kind.variants) {
    let score = null;
    if (variant.regex.test(normalized)) score = [variant.baseLiteral, 1, variant.dirLiteral];
    else if (!kind.exactLocation && variant.baseRegex && variant.baseRegex.test(base)) score = [variant.baseLiteral, 0, 0];
    if (score && (!best || compareScores(score, best) > 0)) best = score;
  }
  return best;
}

// The kind a path is reviewed as, or null. Two kinds describing a path equally well
// is a rulebook defect the caller reports (`tied`); the pick stays deterministic -
// the project's kind before the skill's, then by name.
function matchKind(rulebook, relPath) {
  const normalized = String(relPath).replace(/\\/g, '/');
  let best = null;
  let tied = [];
  for (const kind of rulebook.kinds) {
    const score = scoreOf(kind, normalized);
    if (!score) continue;
    const cmp = best ? compareScores(score, best) : 1;
    if (cmp > 0) {
      best = score;
      tied = [kind];
    } else if (cmp === 0) tied.push(kind);
  }
  if (!best) return { kind: null, tied: [] };
  tied.sort((a, b) => (b.layer - a.layer) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { kind: tied[0], tied: tied.length > 1 ? tied.map((kind) => kind.name) : [] };
}

// The copy of an instruction the reviewer reads: its preamble, then only the items
// this run's plans walk, each already written as the `<id>#<n>` it is ticked and
// cited by - numbering bullets by eye is where a tick came to name the wrong item.
function renderNumbered(instruction, numbers) {
  const lines = [`# ${instruction.name} (\`${instruction.id}\`)`, ''];
  for (const paragraph of instruction.preamble) lines.push(paragraph, '');
  lines.push(`Only the items this run walks are listed; each keeps its rulebook address \`${instruction.id}#<n>\`, so a gap in the numbers is expected.`, '');
  for (const n of numbers) {
    lines.push(`- ${instruction.id}#${n}: ${instruction.items.get(n)}`);
    const extra = instruction.extras && instruction.extras.get(n);
    if (extra && extra.secondQuestion) lines.push(`  - drugie pytanie: ${extra.secondQuestion}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---- Static checks: the map (references/static.md "The map") ----

const staticEngines = ['eslint', 'stylelint', 'builtin'];
const staticLevels = ['decides', 'points'];
const staticEntryKeys = ['engine', 'rule', 'selector', 'restrictedImport', 'message', 'check', 'level', 'options', 'files', 'excludeFiles', 'needsTypes', 'note', 'messageIds'];

// The map files a rulebook layer brings: `<layer>/../static/static-map.json`, so the skill's
// `instructions/` finds `static/static-map.json` beside it and a project's
// `.claude/doh/instructions/` finds `.claude/doh/static/static-map.json` - no caller changes.
function defaultStaticMaps(dirs) {
  return (Array.isArray(dirs) ? dirs : [dirs]).map((dir) => (dir ? path.join(dir, '..', 'static', 'static-map.json') : null));
}

const isGlobList = (v) => (typeof v === 'string' && v.trim() !== '') || (Array.isArray(v) && v.length > 0 && v.every((g) => typeof g === 'string' && g.trim() !== ''));
const nonEmptyText = (v) => typeof v === 'string' && v.trim() !== '';

// One entry checked against the contract's shapes: the reason it is refused, or null. A typo
// must warn - an entry that binds nothing would leave the item walked with nobody noticing.
function staticEntryProblem(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'is not an object';
  const unknown = Object.keys(entry).filter((key) => !staticEntryKeys.includes(key));
  if (unknown.length > 0) return `has unknown key(s) ${unknown.join(', ')}`;
  if (!staticEngines.includes(entry.engine)) return `"engine" ${JSON.stringify(entry.engine)} is not one of ${staticEngines.join(', ')}`;
  if (!staticLevels.includes(entry.level)) return `"level" ${JSON.stringify(entry.level)} is not one of ${staticLevels.join(', ')}`;
  const has = (key) => entry[key] !== undefined;
  if (entry.engine === 'eslint') {
    const shapes = ['rule', 'selector', 'restrictedImport'].filter(has);
    if (shapes.length !== 1) return 'needs exactly one of "rule", "selector" + "message", "restrictedImport" + "message"';
    if (has('check')) return '"check" belongs to builtin entries';
    if (has('rule') && !nonEmptyText(entry.rule)) return '"rule" is not a text';
    if (has('rule') && has('message')) return '"message" belongs to selector / restrictedImport entries';
    if (has('selector') && !nonEmptyText(entry.selector)) return '"selector" is not a text';
    if (has('restrictedImport')) {
      const ri = entry.restrictedImport;
      if (!ri || typeof ri !== 'object' || Array.isArray(ri) || (ri.group === undefined) === (ri.name === undefined)) return '"restrictedImport" needs exactly one of "group" or "name"';
      if (ri.group !== undefined && !isGlobList(ri.group)) return '"restrictedImport" "group" is not a list of patterns';
      if (ri.name !== undefined && !nonEmptyText(ri.name)) return '"restrictedImport" "name" is not a text';
    }
    if (!has('rule') && !nonEmptyText(entry.message)) return '"message" is missing';
    if (has('messageIds') && !has('rule')) return '"messageIds" belongs to "rule" entries';
    if (has('messageIds') && !(Array.isArray(entry.messageIds) && entry.messageIds.length > 0 && entry.messageIds.every(nonEmptyText))) return '"messageIds" is not a list of non-empty texts';
  } else if (entry.engine === 'stylelint') {
    if (!nonEmptyText(entry.rule)) return 'needs a "rule"';
    if (['selector', 'restrictedImport', 'message', 'check'].some(has)) return 'stylelint entries take only "rule" and "options"';
  } else {
    if (!nonEmptyText(entry.check)) return 'needs a "check"';
    if (['rule', 'selector', 'restrictedImport', 'message', 'options'].some(has)) return 'builtin entries take only "check"';
  }
  if (entry.engine !== 'eslint' && has('messageIds')) return '"messageIds" belongs to eslint rule entries';
  if (has('files') && !isGlobList(entry.files)) return '"files" is not a glob or a list of globs';
  if (has('excludeFiles') && !isGlobList(entry.excludeFiles)) return '"excludeFiles" is not a glob or a list of globs';
  if (has('needsTypes') && typeof entry.needsTypes !== 'boolean') return '"needsTypes" is not true or false';
  if (has('note') && typeof entry.note !== 'string') return '"note" is not a text';
  return null;
}

// An item's value - the entries, or `{ partial, rest?, entries }` - as `{ partial, entries }`
// (plus `rest` when given) holding only the valid entries; null when none is left. `rest` is
// checked against the item's text in applyStaticMap, where the text is known.
function normalizeStaticValue(value, address, where, warnings) {
  let partial = false;
  let rest;
  let list = value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const extra = Object.keys(value).filter((key) => key !== 'partial' && key !== 'entries' && key !== 'rest');
    if (extra.length > 0) warnings.push(`${where}: ${address} has unknown key(s) ${extra.join(', ')} - ignored.`);
    if (value.partial !== undefined && typeof value.partial !== 'boolean') warnings.push(`${where}: ${address} "partial" ${JSON.stringify(value.partial)} is not true or false - taken as false.`);
    partial = value.partial === true;
    if (value.rest !== undefined) {
      if (!partial) warnings.push(`${where}: ${address} "rest" on an item that is not partial - ignored.`);
      else if (typeof value.rest !== 'string' || !value.rest.trim()) warnings.push(`${where}: ${address} "rest" is not a non-empty string - ignored.`);
      else rest = value.rest.trim();
    }
    list = value.entries;
  }
  if (!Array.isArray(list)) {
    warnings.push(`${where}: ${address} is neither a list of entries nor { partial, entries } - ignored.`);
    return null;
  }
  const entries = [];
  list.forEach((entry, i) => {
    const problem = staticEntryProblem(entry);
    if (problem) warnings.push(`${where}: ${address} static entry ${i + 1} ${problem} - ignored.`);
    else entries.push(entry);
  });
  if (entries.length === 0) return null;
  return rest !== undefined ? { partial, rest, entries } : { partial, entries };
}

// The layered map: address -> { value, where }. A later map naming an address replaces the
// earlier entry whole, and `[]` removes it. A missing file is no map, not a defect.
function loadStaticMap(maps, warnings = []) {
  const merged = new Map();
  for (const source of maps || []) {
    if (!source) continue;
    let raw = source;
    let where = 'static map';
    if (typeof source === 'string') {
      where = source;
      if (!fs.existsSync(source)) continue;
      try {
        raw = JSON.parse(fs.readFileSync(source, 'utf8'));
      } catch (err) {
        warnings.push(`${where}: not valid JSON (${(err && err.message) || err}) - skipped.`);
        continue;
      }
    }
    if (!raw || typeof raw !== 'object' || !raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) {
      warnings.push(`${where}: no "items" object - skipped.`);
      continue;
    }
    if (raw.version !== undefined && raw.version !== 1) warnings.push(`${where}: version ${JSON.stringify(raw.version)} is not 1 - read as version 1.`);
    for (const [address, value] of Object.entries(raw.items)) {
      if (!reItemId.test(address)) {
        warnings.push(`${where}: "${address}" is not an <id>#<n> address - ignored.`);
        continue;
      }
      if (Array.isArray(value) && value.length === 0) {
        merged.delete(address);
        continue;
      }
      const normalized = normalizeStaticValue(value, address, where, warnings);
      if (normalized) merged.set(address, { value: normalized, where });
    }
  }
  return merged;
}

// Puts `static` on the merged extras of every item the map names. Done after the layers are
// merged, so it never feeds the "extras differ between kinds" check: one map, one value.
function applyStaticMap(staticMap, instructions, kinds, warnings) {
  const planned = new Set();
  for (const kind of kinds) for (const step of kind.plan) for (const n of step.numbers) planned.add(`${step.id}#${n}`);
  for (const [address, { value, where }] of staticMap) {
    const [, id, number] = address.match(reItemId);
    const n = Number(number);
    const instruction = instructions.get(id);
    if (!planned.has(address) || !instruction || !instruction.items.has(n)) {
      warnings.push(`${where}: ${address} is an item no kind's plan holds - ignored.`);
      continue;
    }
    const extra = instruction.extras.get(n) || {};
    if (extra.unverified) {
      warnings.push(`${where}: ${address} is marked "unverified" - no tool can settle it, its static entries are ignored.`);
      continue;
    }
    let item = value;
    if (value.rest !== undefined && value.rest.length >= String(instruction.items.get(n) || '').length) {
      warnings.push(`${where}: ${address} "rest" is not shorter than the item's text - ignored.`);
      const { rest, ...others } = value; // eslint-disable-line no-unused-vars
      item = others;
    }
    instruction.extras.set(n, { ...extra, static: item });
  }
}

// `pattern` as a regular expression over a project-relative forward-slash path: `**` any
// folders (or none), `*` and `?` within one segment, `{a,b}` alternatives. Four operators
// do not earn a dependency.
const globCache = new Map();
function globRegex(pattern) {
  let re = globCache.get(pattern);
  if (re) return re;
  let out = '';
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      const atStart = i === 0 || pattern[i - 1] === '/';
      i++;
      if (atStart && pattern[i + 1] === '/') {
        out += '(?:[^/]*/)*';
        i++;
      } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') {
      out += '(?:';
      depth++;
    } else if (c === '}' && depth > 0) {
      out += ')';
      depth--;
    } else if (c === ',' && depth > 0) out += '|';
    else out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  re = new RegExp(`^${out}$`, 'u');
  globCache.set(pattern, re);
  return re;
}

function globMatch(pattern, relPath) {
  return globRegex(String(pattern)).test(String(relPath).replace(/\\/g, '/').replace(/^\.\//, ''));
}

// The contract's default when an entry has no `files`: the engine's language.
function defaultLanguageMatch(entry, relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (entry.engine === 'builtin') return true;
  if (entry.engine === 'stylelint') return ['.scss', '.css', '.less'].includes(ext);
  const template = typeof entry.rule === 'string' && (entry.rule.startsWith('@angular-eslint/template/') || entry.rule.startsWith('doh/template-'));
  return ext === (template ? '.html' : '.ts');
}

// The entries of an item's `static` that apply to the file at `path`. `kind` is accepted for
// the callers' symmetry; the map is one value in every kind, so it filters nothing.
// eslint-disable-next-line no-unused-vars
// The label static-checks.cjs gives an entry in `clean` and in `skipped` (its entryLabel).
function staticEntryLabel(entry) {
  if (entry.rule) return entry.rule;
  if (entry.check) return entry.check;
  if (entry.selector) return 'no-restricted-syntax';
  if (entry.restrictedImport) return 'no-restricted-imports';
  return '?';
}

// An item's `rest` (the text left to walk) when the static check settled the rest of it on the
// file: the item has `rest`, at least one `decides` entry applies to the file and every one that
// does is in the file's `clean` list (ran, no hit on a changed line). null otherwise - the walker
// then reads the full text. `clean` is the file's `static.json` `clean[address]` (labels).
function staticRestFor(extra, { path: relPath, clean } = {}) {
  const value = extra && extra.static;
  if (!value || !value.partial || typeof value.rest !== 'string' || !Array.isArray(clean)) return null;
  const decides = staticEntriesFor(extra, { path: relPath }).filter((entry) => entry.level === 'decides');
  if (decides.length === 0) return null;
  return decides.every((entry) => clean.includes(staticEntryLabel(entry))) ? value.rest : null;
}

function staticEntriesFor(extra, { path: relPath, kind } = {}) {
  const value = extra && extra.static;
  if (!value || !Array.isArray(value.entries)) return [];
  const normalized = String(relPath || '').replace(/\\/g, '/');
  const any = (globs) => (Array.isArray(globs) ? globs : [globs]).some((g) => globMatch(g, normalized));
  return value.entries.filter((entry) => {
    if (entry.files !== undefined ? !any(entry.files) : !defaultLanguageMatch(entry, normalized)) return false;
    return entry.excludeFiles === undefined || !any(entry.excludeFiles);
  });
}

module.exports = {
  staticEngines, staticLevels, loadStaticMap, staticEntriesFor, staticEntryLabel, staticRestFor, globMatch, defaultStaticMaps,
  reInstructionId, formatItemSpec, expandAlternations, compilePattern, loadRulebook, matchKind, renderNumbered,
  severityLevels, severityRank, unverifiedReasons, fixedSeverity, lightRulebook,
  contentGates, walkerEfforts, loadLocalInstructions, projectRuleDirs, parseLocalMarkdown, appliesTo, planOf, subjectAbsent, reSpecFile,
};
