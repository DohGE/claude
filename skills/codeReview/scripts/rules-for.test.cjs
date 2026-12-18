'use strict';

const test = require('node:test');
const assert = require('node:assert');

const rulesFor = require('./rules-for.cjs');
const findingsFor = require('./findings-for.cjs');

test('the addresses of a finding\'s rule line are read as a report writes them', () => {
  assert.deepStrictEqual(rulesFor.addressesOf('naming#1-3; code-quality#12,#14'), ['naming#1', 'naming#2', 'naming#3', 'code-quality#12', 'code-quality#14']);
  assert.deepStrictEqual(rulesFor.addressesOf('Naming#2, naming#2'), ['naming#2']);
  assert.deepStrictEqual(rulesFor.addressesOf('#3 nonsense'), []);
  assert.throws(() => rulesFor.parseArgs(['--project=/p']), /--ids/);
});

test('a rule is printed with its instruction and severity; an address the rulebook lacks is named', () => {
  const rules = { instructions: new Map([['naming', { name: 'Naming', severity: 'low', items: new Map([[1, 'Files are kebab-case.'], [2, 'Classes are PascalCase.']]), extras: new Map([[2, { severity: 'medium' }]]) }]]) };
  const got = rulesFor.rulesFor('/p', ['naming#1', 'naming#2', 'naming#9', 'other#1'], { rules });
  assert.deepStrictEqual(got.found.map((r) => [r.address, r.severity]), [['naming#1', 'low'], ['naming#2', 'medium']]);
  assert.strictEqual(rulesFor.render(got), '## naming#1 (Naming, low)\nFiles are kebab-case.\n\n## naming#2 (Naming, medium)\nClasses are PascalCase.\n\nUNKNOWN naming#9 other#1\n');
});

test('the shipped rulebook answers for a real address', () => {
  const got = rulesFor.rulesFor(process.cwd(), ['code-quality#1']);
  assert.strictEqual(got.found.length + got.unknown.length, 1);
});

test('the findings of a report are printed by id or by severity, each as four lines', () => {
  const read = () => [
    { id: 'da3d32cd', severity: 'High', file: 'src/a.ts', lines: '4-9', rule: 'naming#2', problem: 'Bad\nname.', expected: 'A good one.' },
    { id: 'b4309764', severity: 'Low', file: 'src/b.ts', lines: '1', rule: 'naming#1', problem: 'p', expected: 'e', prProblem: 'for the pull request' },
  ];
  const byId = findingsFor.findingsFor({ report: 'raport.html', ids: ['da3d32cd', 'ffffffff'] }, { read });
  assert.strictEqual(findingsFor.render(byId), '## da3d32cd high src/a.ts:4-9\nReguła: naming#2\nProblem: Bad name.\nOczekiwane: A good one.\n\nUNKNOWN ffffffff\n');
  const low = findingsFor.findingsFor({ report: 'raport.html', severities: ['low'] }, { read });
  assert.deepStrictEqual(low.found.map((f) => f.id), ['b4309764']);
  assert.match(findingsFor.render(low), /Problem: for the pull request/);
  assert.throws(() => findingsFor.parseArgs(['--report=r.html', '--severity=urgent']), /Unknown --severity/);
  assert.deepStrictEqual(findingsFor.parseArgs(['--report=r.html', '--ids=A1,b2', '--severity=critical+high']), { report: 'r.html', ids: ['a1', 'b2'], severities: ['critical', 'high'] });
});
