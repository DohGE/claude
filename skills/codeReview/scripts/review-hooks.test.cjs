'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const hooks = require('./review-hooks.cjs');
const bundle = require('./review-bundle.cjs');
const { tempDir } = require('./test-helpers.cjs');

const script = path.join(__dirname, 'review-hooks.cjs');
const skillDir = path.resolve(__dirname, '..').replace(/\\/g, '/');
const slash = (p) => p.replace(/\\/g, '/');

// A file bundle cut to what the hooks read: the plan's item lines with a sub-line each, a line
// outside the plan shaped like an item, and a write rule every bundle repeats word for word.
const bundleText = (file, addresses) => [
  `# ${file}`,
  '',
  '## Plan',
  '',
  '### General (`general:1-3`)',
  ...addresses.flatMap((address) => [`- ${address}: Treść pozycji ${address}.`, `  - drugie pytanie: ${address} w tym pliku?`]),
  '',
  '## Zapis części',
  '',
  `- general#1: linia spoza planu zostaje (${file})`,
  '- Szkielet bloku niżej: adresy w kolejności planu.',
  '',
].join('\n');

// One target of two files laid out as review-context.cjs writes it: the run folder
// `runs/<stamp>/feature/` with its work folder (contents, diffs, bundles, the cross bundle), the
// run's context in the cache folder of its branch - the context check-part.test.cjs checks its
// parts against - and the sessions' state in a folder of its own.
function fixture(t, { batches = [], dedupItems = false } = {}) {
  const dir = tempDir(t, 'review-hooks-');
  const branchDir = path.join(dir, 'runs', '2026-01-02-03-04-05', 'feature');
  const reportPath = path.join(branchDir, 'raport.md');
  const workDir = slash(reportPath.replace(/\.md$/, '.work'));
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(reportPath, '# Code Review: feature → master | 2026-01-02 03:04\n');
  const walked = (k, name, lines, addresses) => {
    const stem = `${workDir}/0${k}-${name}`;
    fs.writeFileSync(stem, 'x\n'.repeat(lines));
    fs.writeFileSync(`${stem}.diff`, '@@ -1,5 +1,5 @@\n');
    fs.writeFileSync(`${stem}.bundle.md`, bundleText(`src/${name}`, addresses));
    return { contentPath: stem, diffPath: `${stem}.diff`, bundlePath: `${stem}.bundle.md` };
  };
  const crossBundlePath = `${workDir}/${bundle.crossBundleName}`;
  fs.writeFileSync(crossBundlePath, ['# Przejście międzyplikowe', '', bundle.reportedStart, ...bundle.renderReported(null), bundle.reportedEnd, '', '## Zapis części', ''].join('\n'));
  const context = {
    outputFormat: 'md',
    rulebookNotesPath: `${slash(dir)}/cache/rules/rulebook-notes.md`,
    claudeMd: null,
    checklistPlans: [
      { kind: 'component', role: 'Angular component class.', checklist: ['general:1-3', 'security:1-2', 'component:1-2'] },
      { kind: 'service', role: 'Injectable service.', checklist: ['general:1-3'] },
    ],
    checklistGates: { security: 'The file handles input.' },
    targets: [{
      kind: 'branch',
      branch: 'feature',
      reportPath,
      workDir,
      crossBundlePath,
      batches,
      ...(dedupItems ? { dedupItems: true } : {}),
      commands: { grep: 'grep -rn', assemble: 'node check-part.cjs --context=c --report=r && { …; }' },
      files: [
        { path: 'src/a.ts', status: 'M', plan: 0, checklistTotal: 7, changedLines: '1-5', ...walked(1, 'a.ts', 20, ['general#1', 'general#2', 'component#1']) },
        { path: 'src/b.ts', status: 'A', plan: 1, checklistTotal: 3, changedLines: null, ...walked(2, 'b.ts', 5, ['general#1', 'general#3']) },
      ],
    }],
  };
  const cacheDir = path.join(dir, 'cache', 'feature');
  fs.mkdirSync(cacheDir, { recursive: true });
  const contextPath = path.join(cacheDir, '.review-context-branch.json');
  const save = () => fs.writeFileSync(contextPath, JSON.stringify(context));
  save();
  const stateDir = path.join(dir, 'state');
  return {
    dir, context, target: context.targets[0], contextPath, reportPath, workDir, stateDir, save,
    env: { DOH_REVIEW_STATE_DIR: stateDir },
    part: (k) => bundle.partPathOf(reportPath, k, 2),
    draft: (k) => `${workDir}/raport.part0${k}.draft.md`,
  };
}

// The parts check-part.test.cjs shows passing against this context.
const partA = (general13 = '[x] general#1,#3 — OK (brak wystąpień)') => [
  '## src/a.ts',
  '',
  '🟡 **Medium**',
  '- **Linia:** 4, 9',
  '- **Problem:** Opis.',
  '- **Reguła:** component#1; general#2',
  '- **Expected Result:** Poprawka.',
  '',
  '<!-- checklist: src/a.ts',
  general13,
  '[x] general#2 nazwy — NARUSZENIE (4, 9)',
  '[x] security#1-2 — BRAMKA: plik nie przyjmuje danych z zewnątrz',
  '[x] component#1 OnPush — NARUSZENIE (4, 9)',
  '[ ] component#2 walidatory — NIEZWERYFIKOWANE: działająca aplikacja: komunikat walidacji po wysłaniu formularza',
  '-->',
  '<!-- coverage: src/a.ts 6/7 -->',
  '',
].join('\n');

const partB = [
  '<!-- checklist: src/b.ts',
  '[x] general#1 — OK (L1, L4)',
  '[x] general#2-3 — OK (brak wystąpień)',
  '-->',
  '<!-- coverage: src/b.ts 3/3 -->',
  '',
].join('\n');

const read = (f, file, session = 's1') => hooks.onRead({ session_id: session, tool_name: 'Read', tool_input: { file_path: file } }, f.env);
const compact = (f, session = 's1') => hooks.onCompact({ session_id: session, source: 'compact' }, f.env);
const stateOf = (f, session = 's1') => JSON.parse(fs.readFileSync(path.join(f.stateDir, `${session}.json`), 'utf8'));
const noteOf = (out) => out && out.hookSpecificOutput.additionalContext;

test('read: the context ties the session to its run; a week-old state and a stale lock are cleared', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.stateDir, { recursive: true });
  const old = path.join(f.stateDir, 'old.json');
  fs.writeFileSync(old, '{}');
  const lock = path.join(f.stateDir, 's1.json.lock');
  fs.writeFileSync(lock, '');
  const past = (file, ms) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
  past(old, 8 * 24 * 60 * 60 * 1000);
  past(lock, 20 * 1000);
  assert.strictEqual(read(f, f.contextPath), null);
  assert.deepStrictEqual(stateOf(f), { contextPath: path.resolve(f.contextPath), shown: {}, agents: {} });
  assert.ok(!fs.existsSync(old) && !fs.existsSync(lock));
  // A session id unfit for a file name, or a JSON that is no review context: nothing recorded.
  assert.strictEqual(read(f, f.contextPath, '../s2'), null);
  const other = path.join(f.dir, 'package.json');
  fs.writeFileSync(other, '{"targets":[{}]}');
  assert.strictEqual(read(f, other, 's3'), null);
  assert.deepStrictEqual(fs.readdirSync(f.stateDir), ['s1.json']);
});

test('read: the cross bundle shows what the parts on disk report, rewritten before every Read of it', (t) => {
  const f = fixture(t);
  const cross = f.target.crossBundlePath;
  // No session: the run is found from the report next to the work folder.
  assert.strictEqual(read(f, cross, null), null);
  assert.match(fs.readFileSync(cross, 'utf8'), /\n## Już zgłoszone w częściach plików\n\n- brak\n/);
  assert.ok(!fs.existsSync(f.stateDir));
  fs.writeFileSync(f.part(1), partA());
  fs.writeFileSync(f.part(2), partB);
  assert.strictEqual(read(f, cross), null);
  const text = fs.readFileSync(cross, 'utf8');
  assert.ok(text.includes('\n- src/a.ts: component#1, general#2 (4, 9)\n'), text);
  assert.ok(text.includes('\n- brak - część przejścia nie ma bloku unverified\n'), text);
  assert.ok(text.startsWith(`# Przejście międzyplikowe\n\n${bundle.reportedStart}\n`) && text.endsWith(`${bundle.reportedEnd}\n\n## Zapis części\n`), text);
  assert.strictEqual(stateOf(f).contextPath, f.contextPath);
});

test('read under --dedup-items: an item another bundle showed since the last compaction is a reference, line for line', (t) => {
  const f = fixture(t, { dedupItems: true });
  const [a, b] = f.target.files.map((file) => file.bundlePath);
  assert.strictEqual(read(f, a), null);
  // Its own items again: read as written.
  assert.strictEqual(read(f, a), null);
  const copy = `${f.workDir}/02-b.ts.bundle.dedup.md`;
  assert.deepStrictEqual(read(f, b), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'codeReview --dedup-items: 2 pozycji z treścią z wcześniejszej paczki',
      updatedInput: { file_path: copy },
    },
  });
  const original = fs.readFileSync(b, 'utf8').split('\n');
  const shown = fs.readFileSync(copy, 'utf8').split('\n');
  assert.strictEqual(shown.length, original.length);
  // The item a's bundle showed, and the write rule it showed word for word; the rule line naming
  // this file stays.
  assert.deepStrictEqual(shown.filter((line, i) => line !== original[i]), [
    '- general#1: treść jak w paczce 01-a.ts.bundle.md, przeczytanej wcześniej',
    '- zasada zapisu jak w paczce 01-a.ts.bundle.md',
  ]);
  assert.deepStrictEqual(stateOf(f).shown, {
    'general#1': '01-a.ts.bundle.md', 'general#2': '01-a.ts.bundle.md', 'component#1': '01-a.ts.bundle.md',
    '§- general#1: linia spoza planu zostaje (src/a.ts)': '01-a.ts.bundle.md',
    '§- Szkielet bloku niżej: adresy w kolejności planu.': '01-a.ts.bundle.md',
    'general#3': '02-b.ts.bundle.md',
    '§- general#1: linia spoza planu zostaje (src/b.ts)': '02-b.ts.bundle.md',
  });
  // A compaction takes the texts out of the conversation: the next Read shows them in full.
  assert.ok(compact(f));
  assert.deepStrictEqual(stateOf(f).shown, {});
  assert.strictEqual(read(f, b), null);
});

test('subagent: a sub-agent starting or stopping empties what was shown, so the next bundle is read whole', (t) => {
  const f = fixture(t, { dedupItems: true });
  const [a, b] = f.target.files.map((file) => file.bundlePath);
  const subagent = (session = 's1') => hooks.onSubagent({ session_id: session, hook_event_name: 'SubagentStart', agent_id: 'w1' }, f.env);
  // No run tied to the session: nothing to forget, nothing written.
  assert.strictEqual(subagent(), null);
  assert.strictEqual(subagent('../s2'), null);
  assert.ok(!fs.existsSync(f.stateDir));
  assert.strictEqual(read(f, a), null);
  assert.ok(read(f, b), 'b shows a reference to a');
  assert.notDeepStrictEqual(stateOf(f).shown, {});
  assert.strictEqual(subagent(), null);
  // The target each agent walks stays: it is where that agent's searches go.
  assert.deepStrictEqual(stateOf(f), { contextPath: f.contextPath, shown: {}, agents: { '': f.workDir } });
  assert.strictEqual(read(f, b), null);
  assert.deepStrictEqual(fs.readdirSync(f.workDir).filter((name) => name.endsWith('.dedup.md')), ['02-b.ts.bundle.dedup.md']);
});

test('read without --dedup-items: every bundle is read as written', (t) => {
  const f = fixture(t);
  for (const file of f.target.files) assert.strictEqual(read(f, file.bundlePath), null);
  assert.deepStrictEqual(fs.readdirSync(f.workDir).filter((name) => name.endsWith('.dedup.md')), []);
  assert.deepStrictEqual(stateOf(f), { contextPath: f.contextPath, shown: {}, agents: { '': f.workDir } });
});

test('draft: an Edit that fixes a refused part\'s draft moves it into place, and the drafts waiting behind it follow', (t) => {
  const f = fixture(t);
  const edit = (k) => hooks.onDraft({ tool_name: 'Edit', tool_input: { file_path: f.draft(k), old_string: 'a', new_string: 'b' }, cwd: f.dir });
  fs.writeFileSync(f.draft(2), partB);
  fs.writeFileSync(f.draft(1), partA('[x] general#1,#3 — OK'));
  const refused = edit(1);
  assert.strictEqual(refused.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(noteOf(refused).startsWith('Szkic raport.part01.draft.md nadal nie przechodzi kontroli formatu (codeReview references/walk.md, Step 3 point 4) - popraw kolejnym Edit tylko wskazane miejsca, hook sprawdzi go znowu:\n- '), noteOf(refused));
  assert.ok(noteOf(refused).includes('OK bez dowodu'), noteOf(refused));
  assert.ok(fs.existsSync(f.draft(1)) && !fs.existsSync(f.part(1)));
  fs.writeFileSync(f.draft(1), partA());
  assert.strictEqual(noteOf(edit(1)), 'check-part: raport.part01.md zapisana ze szkicu.\ncheck-part: raport.part02.md zapisana ze szkicu.');
  assert.strictEqual(fs.readFileSync(f.part(2), 'utf8'), partB);
  assert.deepStrictEqual(fs.readdirSync(f.workDir).filter((name) => name.endsWith('.draft.md')), []);
  // A draft older than its part: the part was written again since.
  fs.writeFileSync(f.draft(1), partA('[x] general#1,#3 — OK'));
  const old = new Date(Date.now() - 10 * 1000);
  fs.utimesSync(f.draft(1), old, old);
  assert.strictEqual(noteOf(edit(1)), 'check-part: raport.part01.md zapisano po tym szkicu - szkic był nieaktualny i został usunięty.');
  assert.ok(!fs.existsSync(f.draft(1)));
  // A part itself is check-part.cjs's to check, and a draft outside a run's work folder no one's.
  assert.strictEqual(hooks.onDraft({ tool_name: 'Write', tool_input: { file_path: f.part(1) } }), null);
  const stray = path.join(f.dir, 'raport.part01.draft.md');
  fs.writeFileSync(stray, partA());
  assert.strictEqual(hooks.onDraft({ tool_name: 'Edit', tool_input: { file_path: stray } }), null);
  assert.strictEqual(hooks.onDraft({ tool_name: 'Read', tool_input: { file_path: f.draft(2) } }), null);
});

test('skillLines: from a little before the cut of the re-attached body to the one-time part', (t) => {
  const dir = tempDir(t, 'review-hooks-skill-');
  const file = path.join(dir, 'SKILL.md');
  const body = `${'a'.repeat(99)}\n`.repeat(200);
  // 3 frontmatter lines, then 100-char lines: the cut at body char 19000 opens line 3 + 190 + 1.
  fs.writeFileSync(file, `---\nname: x\n---\n${body}${hooks.oneTimeMarker}\nraz\n`);
  assert.deepStrictEqual(hooks.skillLines(file), { path: file, from: 194, limit: 10 });
  fs.writeFileSync(file, `---\nname: x\n---\n${body}`);
  assert.strictEqual(hooks.skillLines(file), null);
  fs.writeFileSync(file, `---\nname: x\n---\n${hooks.oneTimeMarker}\n${body}`);
  assert.strictEqual(hooks.skillLines(file), null);
  assert.strictEqual(hooks.skillLines(path.join(dir, 'missing.md')), null);
});

test('skillLines: the shipped SKILL.md is re-attached whole after a compaction, and the walk lives in references/walk.md', () => {
  // The orchestration ends before the re-attached head does, so a compaction keeps all of it; the
  // walk's rules - Step 3, the report format, the rationalizations - are in walk.md, which the
  // compaction note names to whoever walks a file next.
  const file = path.join(__dirname, '..', 'SKILL.md');
  assert.strictEqual(hooks.skillLines(file), null);
  const text = fs.readFileSync(file, 'utf8');
  assert.strictEqual(text.split(hooks.oneTimeMarker).length, 2, 'the marker stands once');
  assert.doesNotMatch(text, /^## Step 4 /m, 'the report format is not in SKILL.md');
  const walk = fs.readFileSync(path.join(__dirname, '..', 'references', 'walk.md'), 'utf8');
  assert.match(walk, /^## Step 3 /m);
  assert.match(walk, /^## Step 4 /m);
  assert.match(walk, /^## Skip rationalizations/m);
  assert.doesNotMatch(walk, /^## Step [12] /m, 'and none of the steps run once');
});

test('compact: a run with windows sends its walker again, and the batch Reads stay for a session that cannot dispatch', (t) => {
  const f = fixture(t, { batches: [[1, 2]] });
  f.target.windows = [{ files: [1, 2], brief: `${f.dir}/window01.md` }];
  const lines = hooks.position(f.context, f.contextPath, path.join(f.dir, 'SKILL.md'));
  const at = lines.findIndex((line) => line.startsWith('- okno 1/1: pliki 1-2'));
  assert.ok(at > 0, lines.join('\n'));
  assert.ok(lines[at].includes('`doh:codereview-walker`'));
  assert.ok(lines[at].includes(`\`Read ${f.dir}/window01.md and follow it.\``));
  assert.ok(lines[at].includes('`WINDOW DONE 1-2`'));
  assert.ok(lines[at + 1].startsWith('- partia: pliki 1-2'), 'the Reads of the batch follow, for a session with no Agent tool');
});

test('compact: where the run stands - the next file or batch with its Reads, the cross pass, the assembly', (t) => {
  const f = fixture(t, { batches: [[1, 2]] });
  const skillFile = path.join(f.dir, 'SKILL.md');
  fs.writeFileSync(skillFile, `---\nname: x\n---\n${`${'a'.repeat(99)}\n`.repeat(200)}${hooks.oneTimeMarker}\n`);
  const at = () => hooks.position(f.context, f.contextPath, skillFile);
  const head = [
    'codeReview: sesję skompaktowano w trakcie recenzji. Kontynuuj od miejsca niżej; zapisanych części nie pisz od nowa.',
    `- kontekst: ${f.contextPath}`,
    `- cel 1/1: feature, raport ${f.reportPath}`,
    `- rulebook (Step 2) wraca tylko z pliku: przeczytaj (Read) ${f.context.rulebookNotesPath}`,
  ];
  const skill = `- SKILL.md wrócił po kompaktowaniu tylko do około linii 194 (po wznowieniu sesji - wcale): przeczytaj (Read) ${skillFile} z offset 194 i limit 10 - reszta prowadzenia recenzji.`;
  const walkRules = `- reguły przejścia pliku i format części (Step 3 i 4) są w ${bundle.walkRulesPath}: przeczytaj (Read), zanim sam przejdziesz plik albo zrobisz przejście międzyplikowe.`;
  // What was read before the compaction is gone from the conversation: the batch is read again, whole.
  const readAgain = '- przeczytaj (Read) w jednej odpowiedzi, także to, co czytałeś przed kompaktowaniem - tego tekstu nie ma już w rozmowie, a kilka Grep po pozycjach to kilka odpowiedzi:';
  const [a, b] = f.target.files;
  assert.deepStrictEqual(at(), [
    ...head,
    `- zapisane części plików: 0/2; następny plik 1/2: src/a.ts, część ${f.part(1)}`,
    '- partia: pliki 1-2, ich części razem w jednej odpowiedzi',
    readAgain,
    ...[a.bundlePath, a.contentPath, a.diffPath, b.bundlePath, b.contentPath, b.diffPath].map((p) => `  - ${p}`),
    skill,
    walkRules,
  ]);
  // The batch's first part landed alone: the rest of the batch.
  fs.writeFileSync(f.part(1), partA());
  fs.writeFileSync(f.draft(2), partB);
  assert.deepStrictEqual(at().slice(head.length), [
    `- zapisane części plików: 1/2; następny plik 2/2: src/b.ts, część ${f.part(2)}`,
    readAgain,
    ...[b.bundlePath, b.contentPath, b.diffPath].map((p) => `  - ${p}`),
    `- szkice odrzuconych części czekają na Edit (hook przenosi szkic po Edit): ${f.draft(2)}`,
    skill,
    walkRules,
  ]);
  fs.rmSync(f.draft(2));
  fs.writeFileSync(f.part(2), partB);
  assert.deepStrictEqual(at().slice(head.length, -2), [
    `- części plików zapisane (2/2); następne: przejście międzyplikowe, część ${f.part(3)}`,
    '- przeczytaj (Read) w jednej odpowiedzi:',
    `  - ${f.target.crossBundlePath}`,
    `  - ${skillDir}/references/cross-file.md`,
  ]);
  // A small target makes the pass in the conversation that walked it; any other sends a fresh walker.
  f.target.crossBriefPath = `${f.target.workDir}/cross-file.brief.md`;
  f.target.crossInline = true;
  assert.strictEqual(at()[head.length + 1], '- mały cel (`crossInline`): przejście robisz sam, w tej rozmowie:');
  delete f.target.crossInline;
  assert.match(at()[head.length + 1], /^- robi je świeży agent: /);
  delete f.target.crossBriefPath;
  fs.writeFileSync(f.part(3), '');
  assert.deepStrictEqual(at().slice(head.length, -1), [
    `- następne: złożenie - przeczytaj (Read) ${skillDir}/references/assembly.md i uruchom \`target.commands.assemble\`:`,
    `  ${f.target.commands.assemble}`,
  ]);
  // A context with the assembly of all targets names that one command.
  f.context.commands = { assembleAll: 'node check-part.cjs --context=c --assemble-all' };
  assert.deepStrictEqual(at().slice(head.length, -1), [
    `- następne: złożenie wszystkich celów - przeczytaj (Read) ${skillDir}/references/assembly.md i uruchom \`commands.assembleAll\` (na końcu drukuje podsumowanie Step 5):`,
    '  node check-part.cjs --context=c --assemble-all',
  ]);
  delete f.context.commands;
  // A target with every part written waits for the assembly of all of them: the walk goes on with
  // the next one; a target with no files closes on its first part.
  const empty = { ...f.target, branch: 'hotfix', files: [], batches: [], reportPath: path.join(f.dir, 'runs', '2026-01-02-03-04-05', 'hotfix', 'raport.md') };
  empty.workDir = slash(empty.reportPath.replace(/\.md$/, '.work'));
  fs.mkdirSync(empty.workDir, { recursive: true });
  f.context.targets.push(empty);
  assert.strictEqual(at()[2], `- cel 2/2: hotfix, raport ${empty.reportPath}`);
  assert.ok(!at().some((line) => line.startsWith('- potem cele:')), 'the finished target is no target to walk later');
  fs.rmSync(f.workDir, { recursive: true });
  assert.deepStrictEqual(at().slice(2, 5), [
    `- cel 2/2: hotfix, raport ${empty.reportPath}`,
    head[3],
    `- następne: ${bundle.partPathOf(empty.reportPath, 1, 0)} z jedyną linią \`Nie wykryto zmian do analizy.\`, potem złożenie (${skillDir}/references/assembly.md)`,
  ]);
  fs.rmSync(empty.workDir, { recursive: true });
  assert.strictEqual(at(), null);
});

test('compact: the session\'s run, once assembled, ends its state; a session with no run gets nothing', (t) => {
  const f = fixture(t);
  assert.strictEqual(compact(f), null);
  read(f, f.contextPath);
  const out = compact(f);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(noteOf(out).startsWith(`codeReview: sesję skompaktowano w trakcie recenzji. Kontynuuj od miejsca niżej; zapisanych części nie pisz od nowa.\n- kontekst: ${path.resolve(f.contextPath)}\n`), noteOf(out));
  fs.rmSync(f.workDir, { recursive: true });
  assert.strictEqual(compact(f), null);
  assert.ok(!fs.existsSync(path.join(f.stateDir, 's1.json')));
});

test('registration: the plugin runs every codeReview hook, SKILL.md none of them', () => {
  // A hook in the skill's frontmatter stops firing once the session is compacted - the parts
  // written after it went unchecked - so the plugin's hooks.json carries them all.
  // core.autocrlf may check SKILL.md out with CRLF; the YAML is the same.
  const text = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const front = text.match(/^---\n([\s\S]*?)\n---\n/)[1];
  assert.ok(!/review-hooks\.cjs|check-part\.cjs/.test(front), front);
  const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'hooks', 'hooks.json'), 'utf8'));
  const run = (name, args, timeout) => ({
    hooks: [{ type: 'command', command: 'node', args: [`\${CLAUDE_PLUGIN_ROOT}/skills/codeReview/scripts/${name}`, ...args], timeout }],
  });
  // The compaction note comes through the plugin's shared hook, which asks every skill's part.
  // A resumed session gets the same note, and the end of a turn the orchestrator's /compact hint.
  const shared = (event, timeout) => ({ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/compact-hook.cjs', `--event=${event}`], timeout });
  assert.deepStrictEqual(config.hooks.SessionStart, [
    { matcher: 'compact', hooks: [shared('compact', 10)] },
    { matcher: 'resume', hooks: [shared('resume', 45)] },
  ]);
  assert.deepStrictEqual(config.hooks.Stop, [{ hooks: [shared('stop', 10)] }]);
  assert.ok(require('../../../scripts/compact-hook.cjs').parts.some((file) => file === path.join(__dirname, 'review-hooks.cjs')));
  // Another skill's hooks (fixPr's bash-guard.cjs) sit beside these and are that skill's to test.
  const codeReviewOnly = (groups) => groups.filter((group) => group.hooks.some((h) => h.args.some((a) => a.includes('/skills/codeReview/'))));
  assert.deepStrictEqual(codeReviewOnly(config.hooks.PreToolUse), [
    { matcher: 'Write|Edit|Bash', ...run('check-part.cjs', [], 30) },
    { matcher: 'Read', ...run('review-hooks.cjs', ['--event=read'], 30) },
    { matcher: 'Grep|Glob', ...run('review-hooks.cjs', ['--event=search'], 10) },
  ]);
  assert.ok(config.hooks.PreToolUse.some((group) => group.matcher === 'Bash' && group.hooks.some((h) => h.args.some((a) => a.endsWith('/skills/fixPr/scripts/bash-guard.cjs')))), 'fixPr guards the shell of its worktrees');
  assert.deepStrictEqual(config.hooks.PostToolUse, [{ matcher: 'Write|Edit', ...run('review-hooks.cjs', ['--event=draft'], 30) }]);
  // A sub-agent starts and ends with a conversation of its own: what was shown is forgotten both times.
  const forgets = run('review-hooks.cjs', ['--event=subagent'], 10).hooks[0];
  assert.deepStrictEqual(config.hooks.SubagentStart.flatMap((group) => group.hooks).filter((h) => h.args.some((a) => a.endsWith('review-hooks.cjs'))), [forgets]);
  // SubagentStop also runs fixPr's agent-stop.cjs (a fix agent ends with its JSON alone).
  assert.deepStrictEqual(config.hooks.SubagentStop.flatMap((group) => group.hooks).filter((h) => h.args.some((a) => a.endsWith('review-hooks.cjs'))), [forgets]);
  assert.ok(config.hooks.SubagentStop.flatMap((group) => group.hooks).some((h) => h.args.some((a) => a.endsWith('fixPr/scripts/agent-stop.cjs'))));
  for (const event of ['read', 'draft', 'compact', 'subagent', 'search']) assert.strictEqual(hooks.parseArgs([`--event=${event}`]).event, event);
});

test('CLI: prints the hook\'s JSON; a bad input is exit 0 with no output, a bad argument exit 1', (t) => {
  const f = fixture(t);
  const run = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', env: { ...process.env, ...f.env } });
  let r = run(['--event=read'], JSON.stringify({ session_id: 's1', tool_name: 'Read', tool_input: { file_path: f.contextPath } }));
  assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  r = run(['--event=compact'], JSON.stringify({ session_id: 's1', source: 'compact' }));
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepStrictEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.ok(out.hookSpecificOutput.additionalContext.includes(`następny plik 1/2: src/a.ts, część ${f.part(1)}`));
  r = run(['--event=compact'], 'nie JSON');
  assert.deepStrictEqual([r.status, r.stdout], [0, '']);
  r = run(['--event=draft'], JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: f.draft(1) } }));
  assert.deepStrictEqual([r.status, r.stdout], [0, '']);
  r = run(['--event=nope'], '{}');
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /--event=read\|draft\|compact/);
  assert.strictEqual(run([], '{}').status, 1);
});

test('compact: the walk card rides in every compaction note, since a resumed session gets no SKILL.md back', () => {
  const card = hooks.walkCard(path.join(__dirname, '..', 'SKILL.md'));
  assert.ok(card && card.length >= 5, 'the shipped card is read');
  assert.ok(card.join('\n').length <= 3000, 'the card stays short: it rides in every compaction');
  assert.match(card.join('\n'), /Do odpowiedzi/);
  assert.strictEqual(hooks.walkCard(path.join(__dirname, 'no-such-skill', 'SKILL.md')), null);
});

test('read under --dedup-items with walkers side by side: per agent, or not at all without its id', (t) => {
  const f = fixture(t, { dedupItems: true });
  f.target.parallel = 2;
  fs.writeFileSync(f.contextPath, JSON.stringify(f.context));
  const [a, b] = f.target.files.map((file) => file.bundlePath);
  const readAs = (file, agent) => hooks.onRead({ session_id: 's1', agent_id: agent, tool_name: 'Read', tool_input: { file_path: file } }, f.env);
  // No agent id: any walker may have read the first bundle, so nothing is shown by reference.
  assert.strictEqual(read(f, a), null);
  assert.strictEqual(read(f, b), null);
  // With ids, each walker's own reads: w2 never read a, so b stays whole for it.
  assert.strictEqual(readAs(a, 'w1'), null);
  assert.strictEqual(readAs(b, 'w2'), null);
  assert.ok(readAs(b, 'w1'), 'w1 read a: b shows a reference to it');
  // One walker stopping forgets its own reads only.
  hooks.onSubagent({ session_id: 's1', hook_event_name: 'SubagentStop', agent_id: 'w1' }, f.env);
  const shown = stateOf(f).shown;
  assert.ok(!shown['@w1'] && shown['@w2'], JSON.stringify(shown));
});

test('search: while a branch review runs, a Grep or Glob of the working tree goes to the reviewed revision', (t) => {
  const helpers = require('./test-helpers.cjs');
  const f = fixture(t);
  const project = helpers.initRepo(t, 'review-hooks-project-');
  helpers.commitFile(project, 'src/a.ts', 'export const a = 1;\n', 'a');
  helpers.commitFile(project, 'src/later.ts', 'export const later = 1;\n', 'a later part');
  fs.mkdirSync(path.join(project, 'node_modules', 'lib'), { recursive: true });
  const snapshot = path.join(project, '.claude', 'doh', 'codeReview', 's', '04-05-1');
  fs.mkdirSync(path.join(snapshot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'src', 'a.ts'), 'export const a = 0;\n');
  f.context.project = project;
  Object.assign(f.target, { snapshotDir: slash(snapshot), revision: 'abc1234def5678' });
  fs.writeFileSync(f.contextPath, JSON.stringify(f.context));
  const search = (tool, input) => hooks.onSearch({ session_id: 's1', tool_name: tool, tool_input: input, cwd: project }, f.env);
  assert.strictEqual(search('Grep', { pattern: 'a' }), null, 'no review tied to the session yet');
  read(f, f.target.files[0].bundlePath);
  const moved = search('Grep', { pattern: 'a', path: 'src', output_mode: 'content' });
  assert.strictEqual(moved.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepStrictEqual(moved.hookSpecificOutput.updatedInput, { pattern: 'a', path: `${slash(snapshot)}/src`, output_mode: 'content' });
  assert.match(moved.hookSpecificOutput.permissionDecisionReason, /w recenzowanej rewizji \(abc1234de\): src w snapshotDir/);
  assert.strictEqual(search('Glob', { pattern: '**/*.ts' }).hookSpecificOutput.updatedInput.path, slash(snapshot), 'no path is the project root');
  // A path the reviewed revision lacks while the checkout tracks it belongs to another revision.
  const denied = search('Grep', { pattern: 'x', path: 'src/later.ts' });
  assert.strictEqual(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /src\/later\.ts nie istnieje w recenzowanej rewizji \(abc1234de\)/);
  // The snapshot itself, an untracked folder and a path outside the project stay as they are.
  assert.strictEqual(search('Grep', { pattern: 'x', path: slash(snapshot) }), null);
  assert.strictEqual(search('Grep', { pattern: 'x', path: 'node_modules/lib' }), null);
  assert.strictEqual(search('Grep', { pattern: 'x', path: f.dir }), null);
  assert.strictEqual(search('Read', { file_path: 'src/a.ts' }), null);
  // Assembled - its work folder gone - the review no longer redirects anything.
  fs.rmSync(f.workDir, { recursive: true, force: true });
  assert.strictEqual(search('Grep', { pattern: 'a', path: 'src' }), null);
});

test('search: a pattern that opens with a folder is read from the searched folder, not from the session\'s directory', (t) => {
  const helpers = require('./test-helpers.cjs');
  const f = fixture(t);
  const project = helpers.initRepo(t, 'review-hooks-glob-');
  helpers.commitFile(project, 'src/app/a/a.ts', 'export const a = 1;\n', 'a');
  const snapshot = path.join(project, '.claude', 'doh', 'codeReview', 's', '04-05-1');
  fs.mkdirSync(path.join(snapshot, 'src', 'app', 'a'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'src', 'app', 'a', 'a.ts'), 'export const a = 0;\n');
  f.context.project = project;
  Object.assign(f.target, { snapshotDir: slash(snapshot), revision: 'abc1234def5678' });
  fs.writeFileSync(f.contextPath, JSON.stringify(f.context));
  read(f, f.target.files[0].bundlePath);
  const sent = (tool, input) => {
    const out = hooks.onSearch({ session_id: 's1', tool_name: tool, tool_input: input, cwd: project }, f.env);
    return out && out.hookSpecificOutput.updatedInput;
  };
  const root = slash(snapshot);
  // In the snapshot: the folders a Glob's pattern opens with move into `path`.
  assert.deepStrictEqual(sent('Glob', { pattern: 'src/app/a/*.ts', path: root }), { pattern: '*.ts', path: `${root}/src/app/a` });
  assert.deepStrictEqual(sent('Glob', { pattern: 'src/app/**/*.ts', path: root }), { pattern: '**/*.ts', path: `${root}/src/app` });
  assert.deepStrictEqual(sent('Glob', { pattern: 'src/app/a/a.ts', path: root }), { pattern: 'a.ts', path: `${root}/src/app/a` }, 'a whole file path');
  assert.deepStrictEqual(sent('Glob', { pattern: '*/app/*/a.ts', path: root }), { pattern: '**/*/app/*/a.ts', path: root }, 'no folder to move: any depth');
  assert.deepStrictEqual(sent('Glob', { pattern: 'app/*/a.ts', path: `${root}/src` }), { pattern: '**/*/a.ts', path: `${root}/src/app` });
  // What the tool finds as it is stays as it is.
  assert.strictEqual(sent('Glob', { pattern: '**/a.ts', path: root }), null);
  assert.strictEqual(sent('Glob', { pattern: '*.ts', path: `${root}/src/app/a` }), null);
  // A folder the revision lacks: the Glob finds nothing there, rightly.
  assert.strictEqual(sent('Glob', { pattern: 'src/none/*.ts', path: root }), null);
  // Sent from the working tree to the snapshot, the pattern is rewritten on the way.
  assert.deepStrictEqual(sent('Glob', { pattern: 'src/app/a/*.ts' }), { pattern: '*.ts', path: `${root}/src/app/a` });
  assert.deepStrictEqual(sent('Glob', { pattern: 'a/*.ts', path: 'src/app' }), { pattern: '*.ts', path: `${root}/src/app/a` });
  // A Grep's `glob` filter is read the same way: any depth under the searched folder.
  assert.deepStrictEqual(sent('Grep', { pattern: 'a', path: root, glob: 'src/app/a/*.ts' }), { pattern: 'a', path: root, glob: '**/src/app/a/*.ts' });
  assert.deepStrictEqual(sent('Grep', { pattern: 'a', path: root, glob: '!src/app/**' }), { pattern: 'a', path: root, glob: '!**/src/app/**' });
  assert.deepStrictEqual(sent('Grep', { pattern: 'a', path: 'src', glob: '{app,lib}/a/*.ts' }), { pattern: 'a', path: `${root}/src`, glob: '**/{app,lib}/a/*.ts' });
  assert.strictEqual(sent('Grep', { pattern: 'a', path: root, glob: '*.ts' }), null);
  assert.strictEqual(sent('Grep', { pattern: 'a', path: root, glob: '!**/*.spec.ts' }), null);
});

test('draft: a part written whole lets the drafts waiting behind it land', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.draft(2), partB);
  fs.writeFileSync(f.part(1), partA());
  const landed = hooks.onDraft({ tool_name: 'Write', tool_input: { file_path: f.part(1), content: partA() }, cwd: f.dir });
  assert.strictEqual(noteOf(landed), 'check-part: raport.part02.md zapisana ze szkicu.');
  assert.strictEqual(fs.readFileSync(f.part(2), 'utf8'), partB);
  assert.ok(!fs.existsSync(f.draft(2)));
  assert.strictEqual(hooks.onDraft({ tool_name: 'Write', tool_input: { file_path: f.part(1), content: partA() }, cwd: f.dir }), null, 'nothing left waiting');
});

test('search: the third message in a row that is one search is told to send its lookups together', (t) => {
  const f = fixture(t);
  const stateFile = hooks.statePath('s1', f.env);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ contextPath: f.contextPath, shown: {}, agents: { w1: f.target.workDir } }));
  const at = (agent, now) => hooks.countLookup({ session_id: 's1', agent_id: agent, tool_name: 'Grep', tool_input: { pattern: 'x' } }, f.env, now);
  assert.strictEqual(at('w1', 10000), null, 'the first single search');
  assert.strictEqual(at('w1', 20000), null, 'the second');
  assert.strictEqual(at('w1', 30000), hooks.lookupNote, 'the third in a row');
  assert.strictEqual(at('w1', 40000), null);
  assert.strictEqual(at('w1', 50000), hooks.lookupNote, 'and every second one after it');
  assert.strictEqual(at('w1', 50200), null, 'a second call of the same message');
  assert.strictEqual(at('w1', 60000), null, 'a message of several searches starts the count again');
  assert.strictEqual(at('w1', 70000), null);
  hooks.resetLookups({ session_id: 's1', agent_id: 'w1' }, f.env);
  assert.strictEqual(at('w1', 80000), null, 'a Read in between starts the count again');
  assert.strictEqual(at('w1', 90000), null);
  assert.strictEqual(at('w1', 100000), hooks.lookupNote);
  assert.strictEqual(at('other', 110000), null, 'an agent of no target of the run');
  assert.strictEqual(at(undefined, 120000), null, 'the conversation itself');
});
