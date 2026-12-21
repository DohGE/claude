'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dp = require('./dispatch-plan.cjs');
const bundle = require('./review-bundle.cjs');
const { tempDir } = require('./test-helpers.cjs');

// One target of five files in three windows, two lanes.
function run(t) {
  const dir = fs.realpathSync(tempDir(t, 'cr-dispatch-'));
  const reportPath = path.join(dir, 'runs', 'a', 'raport.md');
  const workDir = path.join(dir, 'runs', 'a', 'raport.work');
  fs.mkdirSync(workDir, { recursive: true });
  const part = (k) => bundle.partPathOf(reportPath, k, 5);
  const window = (k, files, extra = {}) => ({ files, brief: path.join(workDir, bundle.windowBriefName(k)), first: [path.join(workDir, `f${files[0]}.bundle.md`)], lastPart: part(files[1]), ...extra });
  const context = {
    cross: { model: '', effort: 'high' },
    commands: { assembleAll: 'node check-part.cjs --assemble-all' },
    targets: [{
      branch: 'feature/a', reportPath, workDir, parallel: 2, files: [1, 2, 3, 4, 5].map((k) => ({ path: `src/${k}.ts` })),
      windows: [window(1, [1, 2], { model: 'sonnet', effort: 'medium' }), window(2, [3, 4]), window(3, [5, 5], { effort: 'max' })],
      gapsBriefPath: path.join(workDir, bundle.gapsBriefName), crossBriefPath: path.join(workDir, bundle.crossBriefName), crossBundlePath: path.join(workDir, 'cross.md'),
    }],
  };
  const contextPath = path.join(dir, 'cache', '.review-context-branch.json');
  fs.mkdirSync(path.dirname(contextPath), { recursive: true });
  fs.writeFileSync(contextPath, JSON.stringify(context));
  return { contextPath, part, write: (k) => fs.writeFileSync(part(k), 'x') };
}

const ask = (r, over = {}, deps = {}) => dp.plan({ context: r.contextPath, effortParam: true, stopped: [], ...over }, { gaps: () => false, now: () => 'T', ...deps });

test('the first call hands out as many windows as the run has lanes, each a ready Agent call', (t) => {
  const r = run(t);
  const out = ask(r);
  assert.strictEqual(out.state, 'dispatch');
  assert.deepStrictEqual(out.spawn.map((c) => [c.key, c.subagent_type, c.description, c.run_in_background, c.model, c.effort]), [
    ['1:w1', 'doh:codereview-walker', '1:w1 window 1/3', true, 'sonnet', 'medium'],
    ['1:w2', 'doh:codereview-walker', '1:w2 window 2/3', true, undefined, undefined],
  ]);
  assert.match(out.spawn[0].prompt, /^Read .*window01\.md and follow it\. In the same message Read its first batch too:\n- .*f1\.bundle\.md$/);
  assert.match(out.wait, /wait-part\.cjs" --path=".*part0?2\.md" --path=".*part0?4\.md"$/);
  assert.ok(!('assemble' in out));
  // Asked again before anything landed: nothing is handed out twice.
  const again = ask(r);
  assert.deepStrictEqual([again.state, again.spawn, again.wait], ['wait', [], out.wait]);
});

test('a finished window frees its lane; the cross-file pass follows the last window', (t) => {
  const r = run(t);
  ask(r);
  r.write(2);
  const next = ask(r);
  assert.deepStrictEqual(next.spawn.map((c) => c.key), ['1:w3']);
  r.write(4);
  r.write(5);
  const cross = ask(r);
  assert.deepStrictEqual(cross.spawn.map((c) => [c.key, c.subagent_type, c.effort, c.run_in_background]), [['1:cross', 'doh:codereview-cross', 'high', true]]);
  assert.match(cross.wait, /part0?6\.md"$/);
  r.write(6);
  assert.deepStrictEqual(ask(r), { state: 'assemble', spawn: [], wait: null, walkYourself: [], here: [], assemble: 'node check-part.cjs --assemble-all' });
});

test('open items go to a light walker first, in the foreground, once', (t) => {
  const r = run(t);
  [2, 4, 5].forEach(r.write);
  const gaps = ask(r, {}, { gaps: () => true });
  assert.deepStrictEqual(gaps.spawn.map((c) => [c.key, c.model, c.effort, c.run_in_background]), [['1:gaps', 'sonnet', 'medium', false]]);
  assert.strictEqual(gaps.wait, null);
  // Whatever it replied, the pass follows.
  assert.deepStrictEqual(ask(r, {}, { gaps: () => true }).spawn.map((c) => c.key), ['1:cross']);
});

test('an Agent tool without an effort parameter gets the effort line in the prompt', (t) => {
  const r = run(t);
  const out = ask(r, { effortParam: false });
  assert.ok(!('effort' in out.spawn[0]));
  assert.ok(out.spawn[0].prompt.endsWith(`\n${dp.effortLines.medium}`));
  assert.ok(!out.spawn[1].prompt.includes('Effort:'), 'a window with no effort of its own adds nothing');
});

test('a walker that stopped leaves its window to the conversation, and its lane to the next one', (t) => {
  const r = run(t);
  ask(r);
  const out = ask(r, { stopped: ['1:w1'] });
  assert.deepStrictEqual(out.walkYourself.map((w) => [w.key, w.window, w.files]), [['1:w1', 1, '1-2']]);
  assert.deepStrictEqual(out.spawn.map((c) => c.key), ['1:w3']);
  // Walked here: its last part lands, and it is nobody's any more.
  r.write(2);
  assert.deepStrictEqual(ask(r).walkYourself, []);
  [4, 5].forEach(r.write);
  ask(r);
  const cross = ask(r, { stopped: ['1:cross'] });
  assert.deepStrictEqual(cross.walkYourself.map((w) => [w.key, w.cross]), [['1:cross', true]]);
  assert.strictEqual(cross.state, 'yourself');
});

test('the arguments are refused by name', () => {
  assert.throws(() => dp.parseArgs(['--bogus=1']), /Unknown argument/);
  assert.throws(() => dp.parseArgs([]), /--context/);
  assert.deepStrictEqual(dp.parseArgs(['--context=c.json', '--effort-param=no', '--stopped=1:w1,1:w2']), { context: 'c.json', effortParam: false, stopped: ['1:w1', '1:w2'] });
});
