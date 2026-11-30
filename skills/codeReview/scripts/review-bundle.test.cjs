'use strict';

const test = require('node:test');
const assert = require('node:assert');

const rb = require('./review-bundle.cjs');

// An instruction as rulebook.cjs loads it: `items` n -> text, `extras` n -> { facts, probes, secondQuestion, answer }.
function instruction(id, texts, extras = {}, props = {}) {
  return {
    id,
    name: `${id} rules`,
    gate: null,
    preamble: [],
    ...props,
    items: new Map(texts.map((text, i) => [i + 1, text])),
    extras: new Map(Object.entries(extras).map(([n, extra]) => [Number(n), extra])),
  };
}

const unusedExport = { kind: 'export-unused', lines: [3], text: 'eksport x nie ma konsumenta' };
const repeated = { kind: 'repeated-literal', lines: [9, 5], text: 'wartość "a" powtórzona', hint: true };
const crossArea = { kind: 'cross-area-import', lines: [1], text: 'import między obszarami' };

test('a fact binds the first planned item naming its kind, once; a fact no item names is information', () => {
  const instructions = new Map([
    ['a', instruction('a', ['one', 'two'], { 2: { facts: ['export-unused'] } })],
    ['b', instruction('b', ['b one'], { 1: { facts: ['export-unused', 'repeated-literal'] } })],
  ]);
  const facts = [unusedExport, repeated, crossArea];
  const bound = rb.bindFile({ plan: [{ id: 'a', numbers: [1, 2] }, { id: 'b', numbers: [1] }], instructions, filePath: 'src/x.ts', text: 'const x = 1;\n', facts });
  assert.deepStrictEqual(bound.items, {
    'a#2': { strong: [{ kind: 'export-unused', lines: [3], text: unusedExport.text }] },
    'b#1': { hints: [{ kind: 'repeated-literal', lines: [9, 5], text: repeated.text }] },
  }, 'the hint fact binds as a line to answer, the strong one contradicts an OK');
  assert.deepStrictEqual(bound.info, [{ kind: 'cross-area-import', lines: [1], text: crossArea.text }]);

  const reordered = rb.bindFile({ plan: [{ id: 'b', numbers: [1] }, { id: 'a', numbers: [1, 2] }], instructions, filePath: 'src/x.ts', text: '', facts: [unusedExport] });
  assert.deepStrictEqual(Object.keys(reordered.items), ['b#1'], 'plan order decides, not rulebook order');

  const narrowed = rb.bindFile({ plan: [{ id: 'a', numbers: [1] }, { id: 'b', numbers: [1] }], instructions, filePath: 'src/x.ts', text: '', facts: [unusedExport] });
  assert.deepStrictEqual(Object.keys(narrowed.items), ['b#1'], 'an item the plan does not walk binds nothing');
});

test('facts read from part of the repository only point at their lines', () => {
  const instructions = new Map([['a', instruction('a', ['one'], { 1: { facts: ['export-unused'] } })]]);
  const bound = rb.bindFile({ plan: [{ id: 'a', numbers: [1] }], instructions, filePath: 'src/x.ts', text: '', facts: [unusedExport], partial: true });
  assert.deepStrictEqual(bound.items, { 'a#1': { hints: [{ kind: 'export-unused', lines: [3], text: unusedExport.text }] } });
});

test('probe hits merge per line, a pointed-at fact leaves the information list, and a file without text runs no probe', () => {
  const instructions = new Map([['p', instruction('p', ['no console', 'other'], {
    1: { probes: [{ pattern: 'console\\.log', message: 'console.log' }, { pattern: 'console\\.\\w+', message: 'wywołanie console' }] },
    2: { probes: [{ fact: 'cross-area-import' }], secondQuestion: 'Czy import jest potrzebny?' },
  })]]);
  const plan = [{ id: 'p', numbers: [1, 2] }];
  const text = 'console.log(1);\n// console.log(2);\nconsole.warn(3);\n';
  const bound = rb.bindFile({ plan, instructions, filePath: 'src/x.ts', text, facts: [crossArea] });
  assert.deepStrictEqual(bound.items, {
    'p#1': { probes: [{ line: 1, text: 'console.log; wywołanie console' }, { line: 3, text: 'wywołanie console' }] },
    'p#2': { probes: [{ line: 1, text: crossArea.text }], secondQuestion: 'Czy import jest potrzebny?' },
  }, 'a commented-out call is no hit');
  assert.deepStrictEqual(bound.info, []);

  const deleted = rb.bindFile({ plan, instructions, filePath: 'src/x.ts', text: null, facts: [] });
  assert.deepStrictEqual(deleted.items, { 'p#2': { secondQuestion: 'Czy import jest potrzebny?' } });
});

test('an item naming a script answer carries the file\'s answer, and none when the file has no such answer', () => {
  const instructions = new Map([['q', instruction('q', ['no copies'], { 1: { secondQuestion: 'Co wyszukano?', answer: 'repo-search' } })]]);
  const plan = [{ id: 'q', numbers: [1] }];
  const answered = rb.bindFile({ plan, instructions, filePath: 'src/x.ts', text: '', answers: { 'repo-search': 'literał "A b" L1 - nigdzie indziej.' } });
  assert.deepStrictEqual(answered.items, { 'q#1': { secondQuestion: 'Co wyszukano?', answer: 'literał "A b" L1 - nigdzie indziej.' } });
  assert.deepStrictEqual(rb.renderBinding(answered.items['q#1']), ['  - drugie pytanie: Co wyszukano?', '  - odpowiedź skryptu: literał "A b" L1 - nigdzie indziej.']);
  const unanswered = rb.bindFile({ plan, instructions, filePath: 'src/x.ts', text: '', answers: { 'input-binding': 'nigdzie' } });
  assert.deepStrictEqual(unanswered.items, { 'q#1': { secondQuestion: 'Co wyszukano?' } });
});

test('the bundle lists the plan with every binding under its item, then exports, candidates and unbound facts', () => {
  const instructions = new Map([
    ['a', instruction('a', ['first rule', 'second rule'], {}, { gate: 'Only for classes.' })],
    ['b', instruction('b', ['b rule'])],
  ]);
  const kind = { name: 'widget', role: 'A widget.', notes: ['Widgets are special.'], plan: [{ id: 'a', numbers: [2] }, { id: 'b', numbers: [1] }] };
  const bound = {
    items: {
      'a#2': { strong: [unusedExport], hints: [repeated], probes: [{ line: 4, text: 'trafienie' }], secondQuestion: 'Co z L4?' },
    },
    info: [crossArea],
  };
  const text = rb.renderBundle({
    file: { path: 'app/src/x.ts', status: 'M', oldPath: 'app/src/old.ts', changedLines: '3-9', checklistTotal: 2, contentPath: 'w/01-x.ts', diffPath: 'w/01-x.ts.diff' },
    kind,
    instructions,
    bound,
    exports: [
      { name: 'x', line: 3, importers: [], tests: ['app/src/x.spec.ts'], own: true },
      { name: 'y', line: 7, importers: ['app/src/a.ts', 'lib/b.ts'], tests: [], own: false },
    ],
    candidates: [{ path: 'app/src/x.ts', lines: '10-20', sources: ['app/src/z.ts:1-11'], kinds: ['exact'] }],
    factRoot: 'app',
  });
  const lines = text.split('\n');
  const at = (line) => {
    const i = lines.indexOf(line);
    assert.ok(i >= 0, `missing line: ${line}\n${text}`);
    return i;
  };
  at('# app/src/x.ts');
  at('- rodzaj: widget - A widget.');
  at('- status: M (dawniej app/src/old.ts); zmienione linie: 3-9; pozycji planu: 2');
  at('- treść: w/01-x.ts');
  at('- diff: w/01-x.ts.diff');
  assert.ok(rb.renderBundle({ file: { path: 'a.ts', status: 'M', changedLines: '1', checklistTotal: 0, contentPath: 'w/a.ts' }, kind: null, instructions, lineCount: 42 })
    .includes('- treść: w/a.ts (42 linii - numer większy to linia innego pliku albo diffu)'), 'the bundle names the length a line number cannot pass');
  at('- ścieżki w faktach: względem `app/`');
  at('- Widgets are special.');
  const duties = at('## Do odpowiedzi');
  assert.deepStrictEqual(lines.slice(duties + 2, duties + 4), ['- a#2: FAKT L3; WSKAZÓWKA L9, L5; SONDA L4; drugie pytanie', ''],
    'only the items owing an answer, each with what it owes, before the plan');
  assert.ok(duties < at('## Plan'));
  const heading = at('### a rules (`a:2`)');
  assert.strictEqual(lines[heading + 1], 'Bramka: Only for classes.');
  assert.deepStrictEqual(lines.slice(heading + 2, heading + 7), [
    '- a#2: second rule',
    '  - FAKT [export-unused] L3: eksport x nie ma konsumenta',
    '  - WSKAZÓWKA [repeated-literal] L9, L5: wartość "a" powtórzona',
    '  - SONDA L4: trafienie',
    '  - drugie pytanie: Co z L4?',
  ]);
  assert.ok(!lines.includes('- a#1: first rule'), 'an item the plan does not walk is not listed');
  at('- b#1: b rule');
  at('- L3 `x`: brak konsumenta w repozytorium - używany tylko w tym pliku; testy: src/x.spec.ts');
  at('- L7 `y`: src/a.ts, lib/b.ts');
  at('- L10-20 powtarza app/src/z.ts:1-11 (exact)');
  at('- [cross-area-import] L1: import między obszarami');
  const writeRules = at('## Zapis części');
  assert.ok(at('- [cross-area-import] L1: import między obszarami') < writeRules, 'the write rules close the bundle');
  assert.ok(lines.includes('- Zakres adresów (`general#1-5`) tylko z `OK (brak wystąpień)` albo `BRAMKA`; OK z liniami albo ścieżką należy do jednej pozycji.'), 'a file of unknown length gets the range rule');
  assert.ok(lines.some((line) => line.startsWith('- Pozycja z `FAKT`')), 'a bound item gets the binding rule');
  assert.ok(!text.includes('## Dalej') && !text.includes('- część:') && !text.includes('- partia:'));
});

test('the bundle names its part and batch, the fixed severities and item rules, the write rules and the next Reads', () => {
  const instructions = new Map([
    ['q', instruction('q', ['dup', 'copy'], { 1: { severity: 'high', sameAs: ['u#1', 'z#9'] } }, { severity: 'medium', findings: 'per-file' })],
    ['u', instruction('u', ['order', 'runs'], { 1: { sameAs: ['q#1'] }, 2: { unverified: 'narzędzie: recenzja nie uruchamia testów' } })],
  ]);
  const kind = { name: 'spec', role: 'A spec.', notes: [], plan: [{ id: 'q', numbers: [1, 2] }, { id: 'u', numbers: [1, 2] }] };
  const file = { path: 'src/a.spec.ts', status: 'A', changedLines: null, checklistTotal: 4, contentPath: 'w/01-a.spec.ts', diffPath: null };
  const next = rb.renderNext({ nextFiles: [{ bundlePath: 'w/03-c.ts.bundle.md', contentPath: 'w/03-c.ts', diffPath: 'w/03-c.ts.diff' }] });
  const text = rb.renderBundle({ file, kind, instructions, lineCount: 40, partPath: 'r/raport.part01.md', batch: ['src/a.spec.ts', 'src/b.ts'], next });
  const lines = text.split('\n');
  assert.ok(lines.includes('- część: r/raport.part01.md'));
  assert.ok(lines.includes('- partia: src/a.spec.ts, src/b.ts - przejścia po kolei, części razem w jednej odpowiedzi'));
  const q = lines.findIndex((line) => line.startsWith('### q rules'));
  assert.deepStrictEqual(lines.slice(q + 1, q + 6), [
    'Ważność stała: 🟡 **Medium**',
    '- q#1: dup',
    '  - ważność stała: 🔴 **High**',
    '  - ta sama wada: u#1',
    '- q#2: copy',
  ], 'a partner outside the plan is not named');
  const u = lines.findIndex((line) => line.startsWith('### u rules'));
  assert.deepStrictEqual(lines.slice(u + 1, u + 5), [
    '- gotowy werdykt (linie dopisze hook, nie przechodzisz): u#2',
    '- u#1: order',
    '  - ta sama wada: q#1',
    '',
  ], 'a prepared verdict is named, its text is nothing to walk');
  assert.ok(!text.includes('- u#2: runs'));
  const rules = lines.slice(lines.indexOf('## Zapis części'), lines.indexOf('## Dalej'));
  assert.ok(rules.includes('- OK cytuje linie, z których odczytano werdykt, nigdy 20+ z 40 linii; zakres adresów tylko z `OK (brak wystąpień)` albo `BRAMKA`.'));
  assert.ok(rules.includes('- q: jedno znalezisko na plik, pole Reguła wymienia każdą złamaną pozycję; OK spełnione w innym pliku może objąć zakres jej pozycji ścieżką tego pliku.'));
  assert.ok(rules.includes('- Znalezisko pod pozycją z ważnością stałą ma tę ważność (przy kilku adresach najwyższą).'));
  assert.ok(rules.includes('- Gotowy werdykt dopisuje hook, gdy linii brak; OK takiej pozycji jest odrzucane.'));
  // The block's skeleton: plan order, the prepared item left to the check, `…` for each verdict.
  const skeleton = rules.slice(rules.findIndex((line) => line.startsWith('    <!-- checklist: ')));
  assert.ok(skeleton.length > 2 && skeleton.every((line) => line === '' || line.startsWith('    ')), skeleton.join('\n'));
  assert.ok(!skeleton.some((line) => line.includes('u#2')), 'the prepared verdict is the check\'s to write');
  assert.ok(skeleton.some((line) => /^ {4}<!-- coverage: .+ <sprawdzone>\/\d+ -->$/.test(line)));
  assert.ok(!rules.some((line) => line.startsWith('- Pozycja z `FAKT`')), 'nothing bound, no binding rule');
  assert.ok(text.endsWith('## Dalej\n\nZ zapisem części tej partii, w tej samej odpowiedzi, przeczytaj (Read) następną:\n- w/03-c.ts.bundle.md\n- w/03-c.ts\n- w/03-c.ts.diff\n'));
  assert.deepStrictEqual(rb.renderNext({ crossBundlePath: 'w/cross-file.bundle.md', crossPartPath: 'r/raport.part04.md' }), [
    'Ostatni plik celu. Z zapisem części przeczytaj (Read) przejście międzyplikowe:',
    '- w/cross-file.bundle.md',
    `- ${rb.skillDir}/references/cross-file.md`,
    'Jego część: r/raport.part04.md.',
  ]);
});

test('light consecutive files share a batch up to the limits; a heavy file, a file without content or a gap ends it', () => {
  const e = (number, lines, items, chars) => ({ number, lines, items, chars });
  assert.deepStrictEqual(
    rb.planBatches([e(1, 10, 20), e(2, 60, 60), e(3, 61, 5), e(4, 5, 5), e(5, null, 1), ...[6, 7, 8, 9, 10, 11, 12].map((n) => e(n, 5, 5)), e(14, 5, 5)]),
    [[1, 2], [3], [4], [5], [6, 7, 8], [9, 10, 11], [12], [14]],
  );
  assert.deepStrictEqual(rb.planBatches([e(1, 5, 5, 30000), e(2, 5, 5, 20000), e(3, 5, 5, 1)]), [[1, 2], [3]], 'the size cap');
  assert.deepStrictEqual(rb.planBatches([e(1, 10, 50), e(2, 10, 50), e(3, 10, 50)]), [[1, 2], [3]], 'the item cap');
  assert.deepStrictEqual(rb.planBatches([e(1, 60, 1), e(2, 60, 1), e(3, 60, 1)]), [[1, 2], [3]], 'the line cap');
  assert.deepStrictEqual(rb.planBatches([e(1, 5, 61)]), [[1]]);
  assert.deepStrictEqual(rb.readsOf([{ bundlePath: 'b', contentPath: null, diffPath: 'd' }]), ['b', 'd']);
  assert.deepStrictEqual(rb.readsOf([{ bundlePath: 'b', contentPath: 'c', diffPath: 'd', diffInBundle: true }]), ['b', 'c'], 'a diff the bundle carries is no Read');
});

test('a short diff rides at the end of its bundle, fenced past any backtick run of its own', () => {
  const file = { path: 'src/a.ts', status: 'M', changedLines: '2', checklistTotal: 0, contentPath: 'w/01-a.ts', diffPath: 'w/01-a.ts.diff' };
  const patch = 'diff --git a/src/a.ts b/src/a.ts\n@@ -2 +2 @@\n-const t = ``;\n+const t = `x ${```}`;\n';
  assert.ok(rb.diffInlines(patch));
  const next = ['- w/02-b.ts.bundle.md'];
  const text = rb.renderBundle({ file, kind: null, instructions: new Map(), diff: patch, next });
  assert.match(text, /^- diff: w sekcji `## Diff` na końcu tej paczki/m);
  assert.ok(!text.includes('w/01-a.ts.diff'), 'the diff file is not named for a Read');
  assert.ok(text.endsWith(`## Diff\n\n\`\`\`\`diff\n${patch}\`\`\`\`\n\n## Dalej\n\n- w/02-b.ts.bundle.md\n`), text);
  assert.ok(rb.renderBundle({ file, kind: null, instructions: new Map() }).includes('- diff: w/01-a.ts.diff'), 'no diff given, the file is named');
  // A long diff, or one with a line the bundle would cut, stays a Read of its own.
  assert.ok(!rb.diffInlines(`${'+x\n'.repeat(rb.diffInline.lines + 1)}`));
  assert.ok(!rb.diffInlines(`+${'y'.repeat(rb.bundleCaps.lineChars)}\n`));
  assert.ok(!rb.diffInlines('x'.repeat(rb.diffInline.chars + 1)));
  assert.ok(!rb.diffInlines(null) && !rb.diffInlines(''));
});

test('a target too long for one conversation is cut into even windows of whole batches', () => {
  const alone = (count) => Array.from({ length: count }, (_, k) => [k + 1]);
  const flat = () => 20000;
  assert.deepStrictEqual(rb.planWindows(alone(5), flat), [], 'a walk that fits one window has none');
  assert.deepStrictEqual(rb.planWindows(alone(6), flat), [], 'six files of 20k fit one window');
  assert.deepStrictEqual(rb.planWindows(alone(7), flat).map((window) => window.length), [3, 4], 'seven files are two windows, not six and one');
  const long = rb.planWindows(alone(49), flat);
  assert.strictEqual(long.length, 9, '980k tokens of walk at 130k a window, with one more window rather than a stub');
  assert.ok(long.every((window) => window.length >= 5 && window.length <= 6), 'the windows come out even');
  assert.deepStrictEqual(long.flat(2), alone(49).flat(), 'every file lands in exactly one window, in order');
  assert.deepStrictEqual(rb.planWindows(alone(12), () => 1000).map((window) => window.length), [6, 6], 'the file cap cuts a light target');
  // A window holds one walker setting: the light kinds' files are walked on their own.
  assert.deepStrictEqual(rb.planWindows(alone(12), () => 1000, undefined, (batch) => (batch[0] >= 5 && batch[0] <= 8 ? 'sonnet|medium' : '')).map((window) => window.flat()),
    [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]]);
  assert.deepStrictEqual(rb.planWindows([[1], [2, 3], [4]], (number) => (number === 1 ? 130000 : number === 4 ? 10000 : 20000)), [[[1]], [[2, 3], [4]]], 'a batch over the limit has a window of its own, and a batch is never split');
  assert.strictEqual(rb.walkTokens(0), rb.windowLimits.fileTokens);
  assert.strictEqual(rb.walkTokens(30000), rb.windowLimits.fileTokens + 10000, 'a third of the characters Reads bring');
});

test('the cross-file pass sees the repository facts that name a reviewed file, and the ones that name none', () => {
  const files = [{ path: 'projects/a/src/x.ts' }, { path: 'projects/a/src/assets/i18n/en.json' }];
  const cross = [
    'Eksporty bez konsumenta: projects/b/src/y.ts:5 Y, projects/b/src/z.ts:3 Z',
    'Powtórzona wartość "v": projects/b/src/y.ts:9, projects/a/src/x.ts:12',
    'Nieużywane klucze projects/a/src/assets/i18n/en.json: a.b, c.d',
    'Obszar storage ma trasy i w shared/routes/, i w shell/',
  ];
  assert.deepStrictEqual(rb.crossInScope(cross, files), { lines: cross.slice(1), dropped: 1 });
  assert.deepStrictEqual(rb.crossInScope(['Importy: src/x.ts:1 -> ../b'], files, 'projects/a').lines, ['Importy: src/x.ts:1 -> ../b'], 'paths relative to the fact root');
});

test('a window holds as much output as the others: a walk that writes much is cut although its reads fit', () => {
  const alone = (count) => Array.from({ length: count }, (_, k) => [k + 1]);
  const light = () => 10000;
  // Four files that fit one window's reads but write 35k each: no window writes more than 50k.
  const heavy = rb.planWindows(alone(4), light, undefined, () => '', undefined, () => 35000);
  assert.deepStrictEqual(heavy, [[[1]], [[2]], [[3]], [[4]]]);
  const mixed = rb.planWindows(alone(6), light, undefined, () => '', undefined, (number) => (number <= 2 ? 30000 : 5000));
  assert.ok(mixed.every((window) => window.flat().reduce((sum, number) => sum + (number <= 2 ? 30000 : 5000), 0) <= rb.windowLimits.outTokens), JSON.stringify(mixed));
  assert.deepStrictEqual(mixed.flat(2), alone(6).flat(), 'in order, each file once');
  assert.deepStrictEqual(rb.planWindows(alone(4), light, undefined, () => '', undefined, () => 10000), [], 'under both limits: no windows');
  // The estimate: items and written lines, a mechanical walk at a flat cost.
  assert.strictEqual(rb.walkOutput({ items: 100, changed: 50 }), 100 * rb.outputCost.perItem + 50 * rb.outputCost.perChangedLine);
  assert.strictEqual(rb.walkOutput({ items: 100, changed: 50, mechanical: true }), rb.outputCost.mechanical);
});

test('files the script found mechanical share bigger windows of their own, at a lighter cost per file', () => {
  const alone = (count) => Array.from({ length: count }, (_, k) => [k + 1]);
  const mech = (batch) => (batch[0] > 4 ? `${rb.mechanicalClass}sonnet|medium` : '');
  const windows = rb.planWindows(alone(30), (number) => (number > 4 ? rb.walkTokens(3000, rb.mechanicalLimits.fileTokens) : 20000), undefined, mech, rb.limitsOfClass);
  assert.deepStrictEqual(windows.map((window) => window.flat().length), [4, 26 / 2, 26 / 2], 'twenty-six mechanical files in two windows, not three');
  assert.ok(rb.mechanicalLimits.files > rb.windowLimits.files && rb.mechanicalLimits.fileTokens < rb.windowLimits.fileTokens);
  assert.deepStrictEqual(rb.limitsOfClass(''), rb.windowLimits);
});

test('the bundle of a file the script found mechanical says so, with the learned words and where the old ones are left', () => {
  const file = { path: 'src/s3/s3.service.ts', oldPath: 'src/minio/minio.service.ts', status: 'R', changedLines: '3', checklistTotal: 0, contentPath: 'w/01-s3.service.ts', diffPath: 'w/01-s3.service.ts.diff' };
  const text = rb.renderBundle({
    file, kind: null, instructions: new Map(),
    mechanical: { reason: 'substitution', map: { minio: 's3' }, leftovers: { total: 2, hits: [{ path: 'src/a.ts', line: 4, text: 'goToMinIO()' }] } },
  });
  assert.match(text, /## Zmiana mechaniczna \(wykryta przez skrypt\)\n\nCały diff tego pliku: podmiana słów `minio` → `s3`\./);
  assert.match(text, /`<!-- coverage: src\/s3\/s3\.service\.ts mechanical -->`/);
  assert.match(text, /Stare słowa w przeglądanej rewizji \(2, pokazane 1\):\n- src\/a\.ts:4: goToMinIO\(\)/);
  assert.ok(text.indexOf('## Zmiana mechaniczna') < text.indexOf('## Plan'), 'read before the plan');
  assert.ok(!rb.renderBundle({ file, kind: null, instructions: new Map() }).includes('## Zmiana mechaniczna'));
});

test('a mechanical file\'s bundle is short: the gate, the plan\'s addresses and the way to the full bundle', () => {
  const instructions = new Map([['general', { id: 'general', name: 'General', items: new Map([[1, 'Full names.'], [2, 'No magic numbers.']]), extras: new Map(), preamble: [] }]]);
  const kind = { name: 'ts', role: 'TS file', notes: [], plan: [{ id: 'general', numbers: [1, 2] }] };
  const file = { path: 'src/s3.ts', oldPath: 'src/minio.ts', status: 'R', changedLines: '1', checklistTotal: 2, contentPath: 'w/01-s3.ts', diffPath: 'w/01-s3.ts.diff' };
  const mechanical = { reason: 'substitution', map: { minio: 's3' }, leftovers: { total: 0, hits: [] } };
  const next = ['Z zapisem części tej partii, w tej samej odpowiedzi, przeczytaj (Read) następną:', '- w/02.bundle.md'];
  const short = rb.renderBundle({ file, kind, instructions, mechanical, fullPath: 'w/01-s3.ts.full.bundle.md', partPath: 'r/raport.part01.md', next });
  assert.match(short, /## Plan \(skrót\)\n\nPełny plan z treścią pozycji: w\/01-s3\.ts\.full\.bundle\.md/);
  assert.match(short, /- General \(`general:1-2`\)/);
  assert.ok(!short.includes('Full names.'), 'no item text');
  assert.match(short, /## Zapis części\n\n- Zmiana mechaniczna: jeden Write - znaleziska dwóch pytań bramki \(o ile są\) i marker `<!-- coverage: src\/s3\.ts mechanical -->`, bez bloku checklisty\./);
  assert.match(short, /## Dalej\n\nZ zapisem części tej partii/);
  const full = rb.renderBundle({ file, kind, instructions, mechanical, partPath: 'r/raport.part01.md', next });
  assert.ok(full.includes('- general#1: Full names.') && full.includes('<!-- checklist: src/s3.ts'), 'the full bundle walks the checklist');
  assert.ok(short.length < full.length);
});

test('the last batch of a window tells its walker to stop and keeps the lines for a reviewer walking alone', () => {
  const nextFiles = [{ bundlePath: 'w/05.bundle.md', contentPath: 'w/05.ts', diffPath: null }];
  assert.deepStrictEqual(rb.renderNext({ nextFiles, window: { first: 3, last: 4 } }), [
    'Koniec okna (3-4): walker okna zapisuje części tej partii i odpowiada jedną linią `WINDOW DONE 3-4`, niczego więcej nie czytając.',
    'Rozmowa, która przechodzi cel sama: Z zapisem części tej partii, w tej samej odpowiedzi, przeczytaj (Read) następną:',
    '- w/05.bundle.md',
    '- w/05.ts',
  ]);
  const last = rb.renderNext({ crossBundlePath: 'w/cross-file.bundle.md', crossPartPath: 'r/raport.part06.md', window: { first: 9, last: 9 } });
  assert.ok(last[0].startsWith('Koniec okna (9): '));
  assert.ok(last[0].includes('`WINDOW DONE 9`'), 'a window of one file names that file');
  assert.ok(last.includes('- w/cross-file.bundle.md'), 'the cross-file pass stays the alone reviewer\'s next step');
});

test('a window brief names the rules to read, the target settings, every batch with its parts and Reads, and the reply', () => {
  const file = (number, reads) => ({ number, path: `src/f${number}.ts`, partPath: `r/raport.part0${number}.md`, reads });
  const text = rb.renderWindowBrief({
    index: 2,
    total: 3,
    target: { reportPath: 'r/raport.md', htmlReportPath: null, light: true, commands: { grep: 'git grep <pattern>' } },
    batches: [[file(4, ['w/4.bundle.md', 'w/4.ts', 'w/4.diff']), file(5, ['w/5.bundle.md', 'w/5.ts'])], [file(6, ['w/6.bundle.md'])]],
  });
  const lines = text.split('\n');
  assert.strictEqual(lines[0], '# Window 2 of 3: files 4-6');
  assert.ok(text.includes('are in your system prompt, the `doh:codereview-walker` definition'), 'the rules ride in the agent definition');
  assert.ok(text.includes(`Reads ${rb.walkRulesPath} first`), 'and a walker without them reads walk.md');
  assert.ok(text.includes('reply with exactly one line, `WINDOW DONE 4-6`'));
  assert.ok(text.includes('`WINDOW STOPPED <file number>: <reason>`'));
  const settings = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```')));
  assert.deepStrictEqual(settings, { reportPath: 'r/raport.md', htmlReportPath: null, light: true, commands: { grep: 'git grep <pattern>' } });
  assert.deepStrictEqual(lines.slice(lines.indexOf('## Batch 1: files 4-5')), [
    '## Batch 1: files 4-5',
    '',
    '- file 4: src/f4.ts; part r/raport.part04.md',
    '- file 5: src/f5.ts; part r/raport.part05.md',
    '',
    'Reads, in ONE message:',
    '- w/4.bundle.md',
    '- w/4.ts',
    '- w/4.diff',
    '- w/5.bundle.md',
    '- w/5.ts',
    '',
    '## Batch 2: file 6',
    '',
    '- file 6: src/f6.ts; part r/raport.part06.md',
    '',
    'Reads, in ONE message:',
    '- w/6.bundle.md',
    '',
  ]);
  assert.ok(!text.includes('SKILL.md'), 'no walker reads SKILL.md any more');
  assert.strictEqual(rb.windowBriefName(3), 'window03.md');
});

test('the cross bundle names its parts and carries the live section the hook rewrites', () => {
  const instructions = new Map([['code-quality', instruction('code-quality', ['dup', 'copy'], { 1: { severity: 'high' } }, { severity: 'medium' })]]);
  const walked = new Map([['code-quality', new Set([1, 2])]]);
  const text = rb.renderCrossBundle({ instructions, walked, crossPartPath: 'r/raport.part04.md', closingPartPath: 'r/raport.part05.md' });
  const lines = text.split('\n');
  assert.ok(lines.includes('- część: r/raport.part04.md'));
  const item = lines.indexOf('- code-quality#1: dup');
  assert.deepStrictEqual(lines.slice(item - 1, item + 3), ['Ważność stała: 🟡 **Medium**', '- code-quality#1: dup', '  - ważność stała: 🔴 **High**', '- code-quality#2: copy']);
  assert.ok(lines.some((line) => line.includes('r/raport.part05.md') && line.includes('Nie wykryto problemów.')));
  assert.ok(lines.includes('    - **PR Problem:** <English>'));
  assert.ok(!rb.renderCrossBundle({ instructions, walked, withPr: false }).includes('PR Problem'), 'a Markdown run has no PR fields');
  const live = rb.withReported(text, {
    reported: [{ path: 'src/a.ts', entries: ['code-quality#1 (12-18)', 'general#2 (4)'] }],
    open: [{ address: 'unit-tests#24', files: 'src/a.spec.ts, src/b.spec.ts, src/c.spec.ts' }],
  });
  assert.ok(live.includes('## Już zgłoszone w częściach plików\n\n- src/a.ts: code-quality#1 (12-18); general#2 (4)\n'));
  assert.ok(live.includes('- unit-tests#24 (pliki: src/a.spec.ts, src/b.spec.ts, src/c.spec.ts)'));
  assert.ok(!live.includes('wypełnia hook'));
  assert.strictEqual(rb.withReported(live, null), text, 'the section is rewritten in place, markers kept');
  assert.strictEqual(rb.withReported('no markers', null), null);
  assert.deepStrictEqual(rb.renderReported({ reported: [], open: [] }).filter(Boolean), [
    '## Już zgłoszone w częściach plików', '- brak', '## Otwarte w 3+ plikach (blok unverified)', '- brak - część przejścia nie ma bloku unverified',
  ]);
});

test('rulesOf hands check-part the fixed severities, the sameAs pairs and the prepared verdicts', () => {
  const instructions = new Map([
    ['q', instruction('q', ['a', 'b'], { 1: { severity: 'high', sameAs: ['u#1'] } }, { severity: 'medium' })],
    ['u', instruction('u', ['c', 'd'], { 1: { sameAs: ['q#1'] }, 2: { unverified: 'narzędzie: x' } })],
  ]);
  const rules = rb.rulesOf(instructions);
  assert.deepStrictEqual(rules, { severity: { q: 'medium', 'q#1': 'high' }, sameAs: { 'q#1': ['u#1'], 'u#1': ['q#1'] }, prepared: { 'u#2': 'narzędzie: x' }, noSpec: [], handoff: {}, companion: {}, severityInSpec: {} });
  assert.deepStrictEqual(rb.factsDocument({ files: {}, rules }).rules, rules);
  assert.ok(!('rules' in rb.factsDocument({ files: {} })));
});

test('part paths pad like check-part and a line count ignores the final newline', () => {
  assert.strictEqual(rb.partPathOf('r\\raport.md', 3, 5), 'r/raport.part03.md');
  assert.strictEqual(rb.partPathOf('r/raport.md', 3, 98), 'r/raport.part003.md');
  assert.strictEqual(rb.lineCountOf('a\nb\n'), 2);
  assert.strictEqual(rb.lineCountOf('a\nb'), 2);
  assert.strictEqual(rb.lineCountOf(null), null);
  assert.strictEqual(rb.severityText('missing-unit-test'), '🔵 **Missing Unit Test**');
});

test('a file no kind describes gets a bundle without a plan', () => {
  const text = rb.renderBundle({ file: { path: 'x.json', status: 'A', changedLines: null, checklistTotal: 0, contentPath: 'w/x.json', diffPath: null }, kind: null, instructions: new Map() });
  assert.match(text, /- rodzaj: brak/);
  assert.match(text, /- status: A; zmienione linie: cały plik; pozycji planu: 0/);
  assert.match(text, /Brak pozycji do przejścia\./);
  assert.doesNotMatch(text, /diff:|Eksporty|Kandydaci|Fakty spoza/);
});

test('the cross-file bundle walks the reporting instructions and only accessibility#22 of accessibility', () => {
  const instructions = new Map([
    ['code-quality', instruction('code-quality', ['dup', 'copy', 'dead'])],
    ['accessibility', instruction('accessibility', Array.from({ length: 22 }, (_, i) => `a${i + 1}`))],
    ['security', instruction('security', ['s'])],
  ]);
  const walked = new Map([['code-quality', new Set([3, 1])], ['accessibility', new Set([2, 22])], ['security', new Set([1])]]);
  const text = rb.renderCrossBundle({ cross: ['Eksporty bez konsumenta: a.ts:1 x'], instructions, walked, candidates: null, importLedger: 'r/raport.imports.txt' });
  const lines = text.split('\n');
  assert.ok(lines.includes('- księga importów: r/raport.imports.txt'));
  assert.ok(lines.includes('- Eksporty bez konsumenta: a.ts:1 x'));
  assert.ok(lines.includes('### code-quality rules (`code-quality:1,3`)'));
  assert.ok(lines.includes('- code-quality#1: dup') && lines.includes('- code-quality#3: dead') && !lines.includes('- code-quality#2: copy'));
  assert.ok(lines.includes('### accessibility rules (`accessibility:22`)') && lines.includes('- accessibility#22: a22') && !lines.includes('- accessibility#2: a2'));
  assert.ok(!text.includes('security'), 'an instruction the pass does not report under stays out');
  assert.ok(lines.includes('- skan się nie odbył (powód w ostrzeżeniach kontekstu)'));
  const scanned = rb.renderCrossBundle({ instructions, walked, candidates: [{ path: 'a.ts', lines: '1-9', sources: ['b.ts:2-10'], kinds: ['renamed'] }] });
  assert.ok(scanned.includes('- jscpd#1: a.ts:1-9 powtarza b.ts:2-10 (renamed)'), 'numbered: the address of its line in the questions block');
  assert.ok(scanned.includes('    [x] jscpd#1 — OK (<kształt narzucony | dane równoległe | sama składnia>: <dlaczego>)'));
  assert.ok(scanned.includes('## Fakty międzyplikowe\n\n- brak\n'));
});

test('the cross bundle lists the target\'s files with where their content and diff lie, for a pass that holds none in memory', () => {
  const instructions = new Map([['code-quality', instruction('code-quality', ['dup'])]]);
  const walked = new Map([['code-quality', new Set([1])]]);
  const files = [
    { path: 'src/a.reducer.ts', status: 'M', contentPath: 'D:/r/raport.work/01-a.reducer.ts', diffPath: 'D:/r/raport.work/01-a.reducer.ts.diff' },
    { path: 'src/b.ts', status: 'A', contentPath: 'D:/r/raport.work/02-b.ts', diffPath: null },
    { path: 'src/c.ts', status: 'D', contentPath: null, diffPath: 'D:/r/raport.work/03-c.ts.diff' },
    { path: 'src/d.png', status: 'A', contentPath: null, diffPath: null },
    { path: 'src/e.ts', status: 'A', contentPath: 'C:/project/src/e.ts', diffPath: null },
  ];
  const lines = rb.renderCrossBundle({ instructions, walked, files, workDir: 'D:/r/raport.work' }).split('\n');
  const at = lines.indexOf('## Pliki celu');
  assert.ok(at > lines.indexOf('## Fakty międzyplikowe'), 'after the facts');
  assert.ok(at < lines.indexOf('## Pozycje, pod którymi przejście raportuje'), 'before the items');
  assert.deepStrictEqual(lines.slice(at + 2, at + 8), [
    'Treść i diff pliku, w `D:/r/raport.work/`, o ile nazwa nie zaczyna się od `/` albo litery dysku:',
    '- 1 src/a.reducer.ts: 01-a.reducer.ts, 01-a.reducer.ts.diff',
    '- 2 src/b.ts: 02-b.ts',
    '- 3 src/c.ts (usunięty): 03-c.ts.diff',
    '- 4 src/d.png: bez treści',
    '- 5 src/e.ts: C:/project/src/e.ts',
  ], 'work-folder names are short, a project file keeps its whole path, the number is the position in the target');
  assert.ok(!rb.renderCrossBundle({ instructions, walked }).includes('## Pliki celu'), 'no files, no section');
});

test('the rulebook notes carry only the preambles', () => {
  const text = rb.renderRulebookNotes([
    instruction('a', ['x'], {}, { preamble: ['First paragraph.', 'Second paragraph.'] }),
    instruction('b', ['y']),
  ]);
  assert.match(text, /## a rules \(`a`\)\n\nFirst paragraph\.\n\nSecond paragraph\.\n$/);
  assert.doesNotMatch(text, /b rules/);
  assert.match(rb.renderRulebookNotes([instruction('b', ['y'])]), /Żadna z instrukcji tego przebiegu nie ma zasad ogólnych\./);
});

test('a bundle shows where each member is named and which specs cover the file, as context after the plan', () => {
  const file = { path: 'app/src/card.ts', status: 'A', changedLines: null, checklistTotal: 0, contentPath: 'w/01-card.ts', diffPath: null };
  const text = rb.renderBundle({
    file,
    kind: null,
    instructions: new Map(),
    factRoot: 'app',
    members: [
      { cls: 'Card', name: 'user', line: 4, inFile: false, template: false, files: ['app/src/list.html'], tests: [], framework: false },
      { cls: 'Card', name: 'count', line: 8, inFile: true, template: true, files: [], tests: ['app/src/card.spec.ts'], framework: false },
      { cls: 'Card', name: 'unused', line: 7, inFile: false, template: false, files: [], tests: [], framework: false },
      { cls: 'Card', name: 'ngOnInit', line: 16, inFile: false, template: false, files: [], tests: [], framework: true },
    ],
    specs: [{ path: 'app/src/card.spec.ts', cases: [{ kind: 'describe', line: 2, title: 'Card' }, { kind: 'it', line: 3, title: 'counts' }] }],
  });
  const lines = text.split('\n');
  const at = (heading) => lines.indexOf(heading);
  assert.ok(at('## Użycia składowych') > at('## Plan') && at('## Spec') > at('## Użycia składowych'));
  for (const line of [
    '- L4 `Card.user`: pliki: src/list.html',
    '- L8 `Card.count`: w tym pliku; szablon; testy: src/card.spec.ts',
    '- L7 `Card.unused`: nigdzie poza deklaracją',
    '- L16 `Card.ngOnInit`: nigdzie - wywołuje ją framework',
    '- src/card.spec.ts: describe L2 "Card", it L3 "counts"',
  ]) assert.ok(lines.includes(line), line);
  const none = rb.renderBundle({ file, kind: null, instructions: new Map(), specs: [] });
  assert.ok(none.split('\n').includes('- żaden spec nie importuje tego pliku'));
  assert.ok(!none.includes('## Użycia składowych'), 'no members, no section');
  assert.ok(!rb.renderBundle({ file, kind: null, instructions: new Map() }).includes('## Spec'), 'a file that is no source script has none');
});

test('a bundle stays within what one Read opens: long lines cut outside the plan, the least needed sections dropped first', () => {
  const caps = { lineChars: 60, bundleChars: 330 };
  const facts = Array.from({ length: 5 }, () => `- ${'f'.repeat(50)}`);
  const text = ['# a.ts', '', '## Plan', '', `- x#1: ${'p'.repeat(100)}`, '', '## Spec', '', `- ${'s'.repeat(80)}`, '', '## Fakty spoza planu (bez wymogu)', '', ...facts, ''].join('\n');
  const fitted = rb.fitBundle(text, { caps });
  assert.ok(fitted.includes(`- x#1: ${'p'.repeat(100)}`), 'an item text is never cut');
  assert.ok(fitted.includes(`- ${'s'.repeat(58)} … (+22 znaków)`), 'a long line elsewhere is');
  assert.ok(fitted.length <= caps.bundleChars, `${fitted.length}`);
  assert.ok(fitted.includes('## Fakty spoza planu (bez wymogu)\n\n- pominięte: paczka przekroczyła limit odczytu (Read)'), fitted);
  assert.strictEqual(rb.fitBundle('## Plan\n- x', { caps }), '## Plan\n- x');
});

test('a batch holds one walker setting', () => {
  const entry = (number, walker = '') => ({ number, lines: 10, items: 5, chars: 100, walker });
  assert.deepStrictEqual(rb.planBatches([entry(1), entry(2, 'sonnet|medium'), entry(3, 'sonnet|medium'), entry(4)]), [[1], [2, 3], [4]]);
});

test('the cross-file brief sends a fresh agent to the pass, never to the assembly', () => {
  const text = rb.renderCrossBrief({ target: { reportPath: 'r/raport.md', commands: { grep: 'g' } }, crossBundlePath: 'w/cross-file.bundle.md', crossPartPath: 'r/raport.part04.md', closingPartPath: 'r/raport.part05.md' });
  assert.ok(text.includes('1. Read w/cross-file.bundle.md. The rules of the pass are in your system prompt, the `doh:codereview-cross` definition'));
  assert.ok(text.includes('references/cross-file.md and ') && text.includes('in the same message'), 'an agent without them reads the references');
  assert.ok(text.includes(`\`${rb.questionsOpen}\` block`), 'the questions block is named');
  assert.ok(text.includes('r/raport.part04.md in one Write, and r/raport.part05.md when the target found nothing'));
  assert.ok(text.includes('The assembly is not yours') && text.includes('`CROSS DONE`') && text.includes('`CROSS STOPPED: <reason>`'));
  assert.deepStrictEqual(JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))), { reportPath: 'r/raport.md', commands: { grep: 'g' } });
});

test('an item whose subject the file lacks is closed: a line under its heading, out of the skeleton, in the bound facts', () => {
  const instructions = new Map([
    ['a11y', instruction('a11y', ['Alt texts.', 'Labels.', 'Order.'], { 1: { subject: ['<img'] }, 2: { subject: ['<input'], probes: [] }, 3: { subject: ['<img'], unverified: 'działająca aplikacja: fokus' } })],
    ['gen', instruction('gen', ['Names.'], { 1: { subject: ['<img'], secondQuestion: 'Which names?' } })],
  ]);
  const plan = [{ id: 'a11y', numbers: [1, 2, 3] }, { id: 'gen', numbers: [1] }];
  const text = '<input [x]="y" />\n';
  const bound = rb.bindFile({ plan, instructions, filePath: 'src/x.component.html', text });
  // An item with a second question, or a prepared verdict, stays the walker's.
  assert.deepStrictEqual(bound.closed, ['a11y#1']);
  assert.strictEqual(rb.bindFile({ plan, instructions, filePath: 'src/x.component.html', text: null }).closed, undefined, 'no text, nothing closed');
  const file = { path: 'src/x.component.html', status: 'A', changedLines: null, checklistTotal: 4, contentPath: 'w/x.html', diffPath: null };
  const bundle = rb.renderBundle({ file, kind: { name: 'template', role: 'Template.', notes: [], plan }, instructions, bound, partPath: 'r/raport.part01.md' });
  assert.ok(bundle.includes('pozycji planu: 4 (1 zamknął skrypt: przedmiotu brak w pliku)'), bundle);
  assert.ok(bundle.includes('- zamknięte przez skrypt (przedmiotu brak w pliku; linie dopisze hook): a11y#1'));
  assert.ok(!bundle.includes('- a11y#1: Alt texts.'), 'its text is not read');
  assert.ok(bundle.includes('- a11y#2: Labels.'));
  assert.ok(!/\[x\] a11y#1\b/.test(bundle.slice(bundle.indexOf('<!-- checklist:'))), 'the skeleton leaves it out');
  assert.ok(bundle.includes(`OK (${rb.closedEvidence})`), 'the write rules say who writes it');
});

test('an item says what its OK cites, what it hands off, and its severity in a spec file', () => {
  const instructions = new Map([
    ['cq', instruction('cq', ['No copies.'], { 1: { okEvidence: 'pierwsza linia każdego bloku', handoff: ['ut#1', 'zz#9'], severity: 'high', severityInSpec: 'medium' } })],
    ['ut', instruction('ut', ['Test data once.'])],
  ]);
  const plan = [{ id: 'cq', numbers: [1] }, { id: 'ut', numbers: [1] }];
  const render = (filePath) => rb.renderBundle({ file: { path: filePath, status: 'A', changedLines: null, checklistTotal: 2 }, kind: { name: 'k', role: 'K.', notes: [], plan }, instructions });
  const spec = render('src/a.spec.ts');
  assert.ok(spec.includes('  - ważność stała: 🟡 **Medium**'), spec);
  assert.ok(spec.includes('  - dowód OK: pierwsza linia każdego bloku'));
  assert.ok(spec.includes('  - przekazuje: ut#1 - OK tej pozycji może wskazać ten adres'), 'only an address of this plan');
  assert.ok(!spec.includes('zz#9'));
  assert.ok(render('src/a.ts').includes('  - ważność stała: 🔴 **High**'), 'outside a spec its own severity');
  assert.strictEqual(rb.itemSeverity({ severity: 'high', severityInSpec: 'medium' }, true), 'medium');
  assert.strictEqual(rb.itemSeverity({ severity: 'high' }, true), 'high');
});

test('the Spec section lists the file\'s own spec with its cases and other specs by name only', () => {
  const cases = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'it', line: i + 1, title: `case ${i + 1}` }));
  const spec = (p, n) => ({ path: p, cases: cases(n) });
  const own = rb.renderSpecs([spec('src/a/tests/a.enum.spec.ts', 2), ...Array.from({ length: 12 }, (_, i) => spec(`src/c${i}.spec.ts`, 30))], '', 'src/a/a.enum.ts');
  assert.strictEqual(own.length, 2);
  assert.ok(own[0].startsWith('- src/a/tests/a.enum.spec.ts: it L1 "case 1", it L2 "case 2"'));
  assert.ok(own[1].startsWith('- inne spec importujące ten plik, bez przypadków (12): src/c0.spec.ts (30)'));
  assert.ok(own[1].endsWith('(+4)'), own[1]);
  // A file without a spec of its own shows the cases of the one or two specs that test it.
  const borrowed = rb.renderSpecs([spec('src/b.spec.ts', 3)], '', 'src/a.ts');
  assert.deepStrictEqual(borrowed, ['- src/b.spec.ts: it L1 "case 1", it L2 "case 2", it L3 "case 3"']);
  assert.deepStrictEqual(rb.renderSpecs([], '', 'src/a.ts'), ['- żaden spec nie importuje tego pliku']);
});

test('a data file is read in the ranges its diff touched, and owes answers only to the lines it reads', () => {
  assert.deepStrictEqual(rb.readRangesOf('20-21, 30', 300, 6), [[14, 36]]);
  assert.deepStrictEqual(rb.readRangesOf('20, 200', 300, 6), [[14, 26], [194, 206]]);
  assert.strictEqual(rb.readRangesOf('2-90', 100, 6), null, 'most of the file is the whole file');
  assert.strictEqual(rb.readRangesOf('', 100), null);
  const deleted = '@@ -40,2 +39,0 @@\n-  "a": 1,\n-  "b": 2,\n@@ -90 +87,0 @@\n-  "c": 3,\n@@ -1,2 +0,0 @@\n-{\n-}\n';
  assert.strictEqual(rb.deletionAnchorsOf(deleted), '39-40, 87-88, 1', 'a gap is read around the lines on both sides');
  assert.strictEqual(rb.deletionAnchorsOf('@@ -3,2 +3,4 @@\n'), '', 'a hunk that wrote lines has changedLines');
  const withContext = 'diff --git a/en.json b/en.json\n--- a/en.json\n+++ b/en.json\n@@ -10,7 +10,5 @@\n   "x": 1,\n   "y": 2,\n   "z": 3,\n-  "gone": 4,\n-  "gone2": 5,\n   "w": 6,\n';
  assert.strictEqual(rb.deletionAnchorsOf(withContext), '12-13', 'the gap after the third context line, as in the new file');
  assert.deepStrictEqual(rb.readRangesOf(rb.deletionAnchorsOf(deleted), 300, 6), [[1, 7], [33, 46], [81, 94]]);
  assert.strictEqual(rb.textOfRanges('a\nb\nc\nd\ne', [[2, 3], [5, 5]]), 'b\nc\ne');
  const file = { path: 'i18n/en.json', bundlePath: 'w/1.bundle.md', contentPath: 'w/1-en.json', diffPath: 'w/1.diff', readRanges: [[14, 36]] };
  assert.deepStrictEqual(rb.readsOf([file]), ['w/1.bundle.md', 'w/1-en.json (Read: offset 14, limit 23)', 'w/1.diff']);
  const bundle = rb.renderBundle({ file: { ...file, status: 'M', changedLines: '20-21, 30', checklistTotal: 0 }, kind: null, instructions: new Map() });
  assert.ok(bundle.includes('- odczyt treści: plik danych - tylko zakresy L14-36 (Read z offset i limit: offset 14, limit 23)'), bundle);
  const bound = {
    items: {
      'i#2': { strong: [{ kind: 'i18n-duplicate-value', lines: [3, 20], text: 'ta sama fraza: "A" - a (L3), b (L5); "B" - c (L20), d (L21).' }] },
      'i#3': { probes: [{ line: 100, text: 'p' }] },
    },
    info: [{ kind: 'x', lines: [200], text: 'far' }],
  };
  assert.deepStrictEqual(rb.narrowBinding(bound, [[14, 36]]), {
    items: { 'i#2': { strong: [{ kind: 'i18n-duplicate-value', lines: [20], text: 'ta sama fraza: "B" - c (L20), d (L21).' }] } },
    info: [],
  });
});

test('the names a diff removed the declaration of are listed with the places the revision still uses them', () => {
  const file = { path: 'src/a.enum.ts', status: 'M', changedLines: '1', checklistTotal: 0 };
  const bundle = rb.renderBundle({ file, kind: null, instructions: new Map(), removed: [
    { name: 'TapeMediaType', total: 0, hits: [] },
    { name: 'OldThing', total: 2, hits: [{ path: 'src/b.ts', line: 4 }, { path: 'src/c.ts', line: 9 }] },
  ] });
  assert.ok(bundle.includes('## Usunięte deklaracje i ich użycia'));
  assert.ok(bundle.includes('- `TapeMediaType`: nigdzie - żadne użycie nie zostało'));
  assert.ok(bundle.includes('- `OldThing`: 2 miejsc(a) - src/b.ts:4, src/c.ts:9'), bundle);
  // A renamed file's bundle says how its rename reads.
  const renamed = rb.renderBundle({ file: { path: 'src/b.ts', oldPath: 'src/old-b.ts', status: 'R', changedLines: '', checklistTotal: 0 }, kind: null, instructions: new Map() });
  assert.ok(renamed.includes('- zmiana nazwy: nazwę i miejsce porównujesz parą `src/old-b.ts → src/b.ts`'), renamed);
  assert.ok(renamed.includes('sama zmiana nazwy, nie usunięcie treści'));
});

test('a text past one Read is cut into pages, the last one open to the end', () => {
  assert.strictEqual(rb.pagesOf('short\ntext\n'), null);
  const line = 'x'.repeat(992);
  const text = `${Array.from({ length: 120 }, () => line).join('\n')}\n`;
  const pages = rb.pagesOf(text);
  assert.deepStrictEqual(pages, [[1, 45], [46, 90], [91, null]], '1,000 counted characters a line, 45 lines a page');
  assert.deepStrictEqual(rb.pagesOf(Array.from({ length: 4000 }, () => 'a').join('\n')).map((p) => p[0]), [1, 1801, 3601], 'and no page past 1,800 lines');
  const reads = rb.readsOf([{ bundlePath: 'w/01.bundle.md', bundlePages: pages, contentPath: 'w/01.ts', contentPages: [[1, 10], [11, null]], diffPath: 'w/01.diff' }]);
  assert.deepStrictEqual(reads, [
    'w/01.bundle.md (Read: offset 1, limit 45; offset 46, limit 45; offset 91)',
    'w/01.ts (Read: offset 1, limit 10; offset 11)',
    'w/01.diff',
  ]);
});

test('the cross bundle keeps its live section last, a page of its own when the rest is long', () => {
  const head = ['# Przejście międzyplikowe', ...Array.from({ length: 60 }, (_, i) => `- fakt ${i} ${'y'.repeat(900)}`), '## Zapis części'];
  const text = [...head, rb.reportedStart, '- jak wyżej', rb.reportedEnd, ''].join('\n');
  const pages = rb.crossPagesOf(text);
  const live = head.length + 1;
  assert.deepStrictEqual(pages[pages.length - 1], [live, null], 'the live section from its marker to the end');
  assert.strictEqual(pages[pages.length - 2][1], live - 1);
  assert.strictEqual(rb.crossPagesOf(['# x', rb.reportedStart, rb.reportedEnd].join('\n')), null, 'a short bundle is one Read');
  assert.match(rb.renderCrossBrief({ target: {}, crossBundlePath: 'w/cross.md', crossPartPath: 'p.md', crossPages: pages }), /Read w\/cross\.md in \d pages, one Read each, all in ONE message \(offset 1, limit/);
});

test('the gaps brief runs the script that lists the open items and says how to settle them', () => {
  const text = rb.renderGapsBrief({ target: { reportPath: 'r/raport.md', workDir: 'r/raport.work' } });
  assert.ok(text.includes('check-part.cjs" --report="r/raport.md" --gaps'));
  assert.ok(text.includes(rb.gapsReplies.none) && text.includes(rb.gapsReplies.done) && text.includes(rb.gapsReplies.stopped));
});

test('the bundle lists the patterns a script found, each with the item to confirm or drop', () => {
  const instructions = new Map();
  const file = { path: 'a.component.html', status: 'M', changedLines: '2', checklistTotal: 0, contentPath: 'w/a.html' };
  const text = rb.renderBundle({ file, kind: null, instructions, hints: [{ line: 2, item: 'component-template#2', note: '`rows()` is read 2 times' }] });
  assert.ok(text.includes('## Wzorce wykryte skryptem'));
  assert.ok(text.includes('- L2 → component-template#2: `rows()` is read 2 times'));
  assert.ok(!rb.renderBundle({ file, kind: null, instructions }).includes('Wzorce wykryte'), 'no section without a hint');
});

test('an import ledger past one Read is named with its pages in the cross bundle', () => {
  const b = require('./review-bundle.cjs');
  const text = b.renderCrossBundle({ instructions: new Map(), walked: new Map(), importLedger: 'w/raport.imports.txt', importLedgerPages: [[1, 900], [901, null]] });
  assert.ok(text.includes('- księga importów: w/raport.imports.txt (Read: offset 1, limit 900; offset 901)'), text.slice(0, 400));
});

test('a bundle lists its file\'s folder: the files, and each subfolder with its own', () => {
  const b = require('./review-bundle.cjs');
  const paths = ['src/a/x.component.ts', 'src/a/x.component.html', 'src/a/tests/x.component.spec.ts', 'src/a/ui/y/y.ts', 'src/b/z.ts'];
  assert.deepStrictEqual(b.folderListing('src/a/x.component.ts', paths), ['- x.component.html', '- x.component.ts', '- tests/: x.component.spec.ts', '- ui/']);
  assert.deepStrictEqual(b.folderListing('top.ts', ['top.ts']), ['- top.ts']);
});

test('a modified file closes too the items whose subject only its untouched lines hold', () => {
  const b = require('./review-bundle.cjs');
  const instructions = new Map([['a11y', { id: 'a11y', extras: new Map([[1, { subject: ['<img'] }], [2, { subject: ['<button'] }], [3, { subject: ['<p'] }]]) }]]);
  const plan = [{ id: 'a11y', numbers: [1, 2, 3] }];
  const text = '<img src="a" alt="a">\n<p>one</p>\n<button>go</button>\n';
  const bound = b.bindFile({ plan, instructions, filePath: 'x.html', text, changedText: '<p>one</p>' });
  assert.deepStrictEqual([bound.closed, bound.closedUntouched], [['a11y#1', 'a11y#2'], ['a11y#1', 'a11y#2']]);
  const whole = b.bindFile({ plan, instructions, filePath: 'x.html', text: '<p>one</p>\n' });
  assert.deepStrictEqual([whole.closed, whole.closedUntouched], [['a11y#1', 'a11y#2'], undefined], 'an added file: absent from the file');
});

test('static checks: a settled item closes, a decides hit is STATYCZNA, a points hit a SONDA, clean rules print, a fact keeps it open', () => {
  const instructions = new Map([
    ['c', instruction('c', ['OnPush.', 'Control flow.', 'Switch default.', 'Mixed.', 'Second.'], { 5: { secondQuestion: 'Which?' } })],
  ]);
  const plan = [{ id: 'c', numbers: [1, 2, 3, 4, 5] }];
  const staticFile = {
    decided: ['c#1', 'c#2', 'c#3', 'c#5'],
    clean: { 'c#4': ['no-console'] },
    hits: [
      { address: 'c#2', level: 'decides', line: 7, endLine: 9, rule: '@angular-eslint/template/prefer-control-flow', message: 'Use @if', inChange: true },
      { address: 'c#3', level: 'points', line: 4, endLine: 4, rule: 'doh/template-switch-default', message: 'no default', inChange: true },
      { address: 'c#1', level: 'decides', line: 2, endLine: 2, rule: 'x', message: 'outside the change', inChange: false },
    ],
  };
  const bound = rb.bindFile({ plan, instructions, filePath: 'src/x.component.html', text: '<p></p>\n', staticFile });
  assert.deepStrictEqual(bound.closed, ['c#1'], 'a hit outside the change does not keep it open; a second question does');
  assert.deepStrictEqual(bound.closedStatic, ['c#1']);
  assert.deepStrictEqual(bound.items['c#2'].static, [{ line: 7, endLine: 9, rule: '@angular-eslint/template/prefer-control-flow', message: 'Use @if' }]);
  assert.deepStrictEqual(bound.items['c#3'].probes, [{ line: 4, text: 'doh/template-switch-default - no default' }]);
  assert.deepStrictEqual(bound.staticClean, { 'c#4': ['no-console'] });
  const withFact = rb.bindFile({ plan, instructions: new Map([['c', instruction('c', ['a', 'b', 'c', 'd', 'e'], { 1: { facts: ['k'] } })]]), filePath: 'src/x.component.html', text: '', staticFile, facts: [{ kind: 'k', lines: [3], text: 't' }] });
  assert.deepStrictEqual(withFact.closedStatic, ['c#5'], 'a fact binds c#1: it stays the walker\'s');
  const file = { path: 'src/x.component.html', status: 'M', changedLines: '1-9', checklistTotal: 5, contentPath: 'w/x.html', diffPath: null };
  const bundle = rb.renderBundle({ file, kind: { name: 'template', role: 'Template.', notes: [], plan }, instructions, bound, partPath: 'r/raport.part01.md' });
  assert.ok(bundle.includes('- zamknięte przez skrypt (statyczna: czysto; linie dopisze hook): c#1'), bundle);
  assert.ok(bundle.includes('  - STATYCZNA L7-L9: @angular-eslint/template/prefer-control-flow - Use @if'));
  assert.ok(bundle.includes('  - SONDA L4: doh/template-switch-default - no default'));
  assert.ok(bundle.includes('  - statyczna: czysto - no-console'));
  assert.ok(bundle.includes('`STATYCZNA` to werdykt narzędzia'));
  assert.ok(bundle.includes('[x] c#2 — … (L7)'), 'the skeleton names the hit line');
});

test('static lines past the cap end with a count', () => {
  const instructions = new Map([['c', instruction('c', ['One.'])]]);
  const hits = Array.from({ length: 11 }, (_, i) => ({ address: 'c#1', level: 'decides', line: i + 1, endLine: i + 1, rule: 'r', message: 'm', inChange: true }));
  const bound = rb.bindFile({ plan: [{ id: 'c', numbers: [1] }], instructions, filePath: 'a.ts', text: '', staticFile: { decided: ['c#1'], clean: {}, hits } });
  const lines = rb.renderBinding(bound.items['c#1']);
  assert.strictEqual(lines.length, 9);
  assert.strictEqual(lines[8], '  - … i 3 kolejnych');
});

test('a partial item prints its map "rest" only when every applicable decides entry ran clean and nothing hit', () => {
  const any = { engine: 'eslint', rule: '@typescript-eslint/no-explicit-any', level: 'decides' };
  const sel = { engine: 'eslint', selector: 'X', message: 'm', level: 'decides', files: '**/*.facade.ts' };
  const full = 'No any; every export declares its return type.';
  const rest = 'Every export declares its return type.';
  const instructions = new Map([['c', instruction('c', [full], { 1: { static: { partial: true, rest, entries: [any, sel] } } })]]);
  const plan = [{ id: 'c', numbers: [1] }];
  const render = (filePath, staticFile) => {
    const bound = rb.bindFile({ plan, instructions, filePath, text: 'x\n', staticFile });
    const file = { path: filePath, status: 'M', changedLines: '1-9', checklistTotal: 1, contentPath: 'w/x.ts', diffPath: null };
    return { bound, bundle: rb.renderBundle({ file, kind: { name: 'ts', role: 'TS.', notes: [], plan }, instructions, bound, partPath: 'r/raport.part01.md' }) };
  };
  const clean = { decided: [], clean: { 'c#1': ['@typescript-eslint/no-explicit-any'] }, hits: [] };
  const short = render('src/a.util.ts', clean);
  assert.deepStrictEqual(short.bound.staticRest, ['c#1'], 'the facade-only selector does not apply to a util');
  assert.ok(short.bundle.includes(`- c#1: ${rest}\n`), short.bundle);
  assert.ok(!short.bundle.includes(full));
  assert.ok(short.bundle.includes(`  - statyczna: czysto - @typescript-eslint/no-explicit-any (${rb.staticRestNote})`));
  const skipped = render('src/a.facade.ts', clean);
  assert.strictEqual(skipped.bound.staticRest, undefined, 'the selector applies to a facade but did not run');
  assert.ok(skipped.bundle.includes(`- c#1: ${full}`));
  assert.ok(skipped.bundle.includes('  - statyczna: czysto - @typescript-eslint/no-explicit-any\n'));
  const both = render('src/a.facade.ts', { decided: [], clean: { 'c#1': ['@typescript-eslint/no-explicit-any', 'no-restricted-syntax'] }, hits: [] });
  assert.deepStrictEqual(both.bound.staticRest, ['c#1']);
  const hit = render('src/a.util.ts', { decided: [], clean: { 'c#1': ['@typescript-eslint/no-explicit-any'] }, hits: [{ address: 'c#1', level: 'decides', line: 2, endLine: 2, rule: 'no-restricted-syntax', message: 'm', inChange: true }] });
  assert.strictEqual(hit.bound.staticRest, undefined);
  assert.ok(hit.bundle.includes(`- c#1: ${full}`));
  assert.ok(hit.bundle.includes('  - STATYCZNA L2: no-restricted-syntax - m'));
  const noStatic = render('src/a.util.ts', null);
  assert.ok(noStatic.bundle.includes(`- c#1: ${full}`), 'no runner result: the full text');
});
