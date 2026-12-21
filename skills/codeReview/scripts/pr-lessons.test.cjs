'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const pl = require('./pr-lessons.cjs');
const rulebook = require('./rulebook.cjs');
const { tempDir } = require('./test-helpers.cjs');

function setup(t, lessons) {
  const project = fs.realpathSync.native(tempDir(t, 'cr-lessons-'));
  const from = path.join(project, 'result.json');
  fs.writeFileSync(from, JSON.stringify({ lessons }));
  return { project, from };
}

const switchLesson = { files: 'ts', rule: 'An effect that sends a command uses `mergeMap`, `concatMap` or `exhaustMap`, never `switchMap`, which cancels the in-flight request.', example: '`switchMap(() => this.api.writeLabel())` → `mergeMap(...)`', source: 'PR #2742' };
const specLesson = { files: 'spec', rule: 'A test of a blocked submit asserts the emit was not called, not only that the form is invalid.' };

test('add writes new lessons into a local rule file per group that the rulebook loads', (t) => {
  const { project, from } = setup(t, [switchLesson, specLesson]);
  const out = pl.add(project, [from], null, false);
  assert.deepStrictEqual(out.added.map((a) => a.group), ['ts', 'spec']);
  const warnings = [];
  const loaded = rulebook.loadLocalInstructions(path.join(project, '.claude', 'doh', 'local'), warnings);
  assert.deepStrictEqual(warnings, []);
  assert.deepStrictEqual(loaded.map((l) => l.entry.id).sort(), ['pr-lessons-spec', 'pr-lessons-ts']);
  assert.match(fs.readFileSync(path.join(project, '.claude', 'doh', 'local', 'pr-lessons-ts.md'), 'utf8'), /never `switchMap`.*Example: .*\(PR #2742\)/);
});

test('a lesson the project already carries is listed as known and not added again; --pick chooses', (t) => {
  const { project, from } = setup(t, [switchLesson, specLesson]);
  pl.add(project, [from], [1], false);
  const listed = pl.candidates(project, [from]);
  assert.strictEqual(listed[0].known, 'pr-lessons-ts.md');
  assert.strictEqual(listed[1].known, null);
  const again = pl.add(project, [from], null, false);
  assert.deepStrictEqual(again.added.map((a) => a.n), [2]);
  assert.match(again.skipped[0].why, /already in pr-lessons-ts\.md/);
  const third = pl.add(project, [from], null, true);
  assert.deepStrictEqual(third.added, [], 'nothing new left');
});

// 2026-11-16: two agents wrote one data-test rule in two wordings, and the user was offered both.
test('a lesson another candidate already words differently is listed as that candidate\'s twin', (t) => {
  const { project, from } = setup(t, [
    { files: 'html', rule: 'Name a data-test hook after the element\'s purpose and end it with the control kind, never the control kind alone.' },
    { files: 'html', rule: 'A data-test value ends with the kind of control it hooks (-toggle, -select, -input, -button).' },
    switchLesson,
    specLesson,
  ]);
  const listed = pl.candidates(project, [from]);
  assert.strictEqual(listed[1].known, '#1');
  assert.deepStrictEqual([listed[0].known, listed[2].known, listed[3].known], [null, null, null], 'different rules stay apart');
});

test('history keeps the reviewers\' threads of the last closed pull requests', (t) => {
  const project = fs.realpathSync.native(tempDir(t, 'cr-history-'));
  const out = path.join(project, 'h.json');
  const github = {
    repoSlug: () => ({ owner: 'o', repo: 'r' }),
    request: () => ({ ok: true, json: [{ number: 7, title: 'feat: x' }, { number: 6, title: 'feat: y' }] }),
  };
  const api = {
    reviewThreads: (p, s, n) => ({ threads: n === 7 ? [
      { path: 'a.ts', line: 3, isResolved: true, diffHunk: '@@', comments: [{ author: 'ann', isBot: false, body: 'Use mergeMap here.' }] },
      { path: 'b.ts', line: 1, isResolved: false, comments: [{ author: 'scanner', isBot: true, body: 'CVE' }] },
    ] : [] }),
  };
  const res = pl.history(project, 2, out, { github, api });
  assert.deepStrictEqual([res.prs, res.threads], [2, 1]);
  assert.strictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).threads[0].comments[0].body, 'Use mergeMap here.');
});

// The question "add all / these / none" held a finished fixPr run's summary back (25 questions,
// 539 minutes of waiting in a month's runs).
test('offer writes the candidates and the command that adds them to a file, and adds nothing', (t) => {
  const { project, from } = setup(t, [switchLesson, specLesson]);
  pl.add(project, [from], [2], false);
  const out = path.join(project, 'run-lessons.md');
  const res = pl.offer(project, [from], out, { script: '/k/pr-lessons.cjs' });
  assert.deepStrictEqual([res.offered, res.known, res.out], [1, 1, out]);
  assert.strictEqual(res.add, `node "/k/pr-lessons.cjs" --action=add --project="${project.replace(/\\/g, '/')}" --from="${from.replace(/\\/g, '/')}"`);
  const text = fs.readFileSync(out, 'utf8');
  assert.match(text, /1\. \[ts\] An effect that sends a command/);
  assert.match(text, /2\. \[spec\] .* — znana: /);
  assert.ok(text.includes(`${res.add} --pick=1,3`));
  assert.ok(!fs.existsSync(path.join(project, '.claude', 'doh', 'local', 'pr-lessons-ts.md')), 'the new one is only offered');
  // Nothing new: no file, nothing to name.
  pl.add(project, [from], null, false);
  const none = pl.offer(project, [from], path.join(project, 'none.md'));
  assert.deepStrictEqual([none.offered, none.out], [0, null]);
  assert.ok(!fs.existsSync(path.join(project, 'none.md')));
  assert.throws(() => pl.parseArgs(['--action=offer', '--from=a.json']), /offer needs --out/);
});

test('learn: the history and the lessons agent\'s brief in one call', (t) => {
  const project = fs.realpathSync(tempDir(t, 'prl-learn-'));
  const history = (p, prs, out) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, '{}');
    return { out, prs, threads: 3, warnings: [], errors: [] };
  };
  const got = pl.learn(project, 20, { history });
  assert.deepStrictEqual([got.threads, got.errors], [3, []]);
  const brief = fs.readFileSync(got.agentPrompt, 'utf8');
  assert.ok(brief.includes('pr-history.json') && brief.includes('pr-lessons.json'), 'the brief names both files');
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(brief));
  assert.match(got.offer, /--action=offer .*--from=".*pr-lessons\.json" --out=".*pr-lessons-offer\.md"$/);
  const none = pl.learn(project, 20, { history: () => ({ threads: 0, warnings: [], errors: [] }) });
  assert.deepStrictEqual([none.agentPrompt, none.lessons], [null, null], 'nothing to learn from: no agent');
  assert.strictEqual(pl.parseArgs(['--action=learn', '--prs=5']).prs, 5);
});
