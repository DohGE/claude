'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rr = require('./restack-run.cjs');

const tempProject = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doh-restack-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const prs = { 'part-1': { number: 11, url: 'u1' }, 'part-2': { number: 12, url: 'u2' } };
const part = (branch, over = {}) => ({ branch, parent: branch === 'part-1' ? 'master' : 'part-1', status: 'landed', commit: 'bbbbbbb2222', oldTip: 'aaaaaaa1111', rebased: true, pushed: true, gate: 'green', redSteps: [], conflictFiles: [], autoResolved: [], worktree: null, warnings: [], errors: [], ...over });

test('the argument line is read by the script: flags from anywhere, the rest is the stack', () => {
  assert.deepStrictEqual(rr.parseRaw('part-1;part-2 --no-push --base=develop'), { stack: 'part-1;part-2', base: 'develop', ontoBase: 'yes', push: 'no', gate: 'yes', dryRun: false, resume: false, start: '', parentOldTip: '' });
  assert.strictEqual(rr.parseRaw('--no-onto-base part-2, part-3').stack, 'part-2;part-3');
  assert.deepStrictEqual([rr.parseRaw('--dry-run p').dryRun, rr.parseRaw('--no-gate p').gate, rr.parseRaw('--resume').resume], [true, 'no', true]);
  assert.throws(() => rr.parseRaw('p --start=part-2'), /--parent-old-tip/);
  assert.throws(() => rr.parseRaw('p --force'), /Nieznana flaga --force/);
});

test('plan: the run is kept, the plan is told in Polish, and a climb follows - or not', (t) => {
  const project = tempProject(t);
  const calls = [];
  const answer = { stack: ['part-1', 'part-2'], base: 'master', prs, ok: ['master <- part-1'], broken: [{ parent: 'part-1', child: 'part-2', command: 'git rebase --onto origin/part-1 x part-2' }], preflight: { ok: true, checks: [] }, warnings: ['2 commits of part-1 are already in master'], errors: [] };
  const run = (name, flags) => { calls.push([name, ...flags]); return answer; };
  const out = rr.plan({ project, raw: 'part-2', language: 'Polish' }, { run });
  assert.strictEqual(out.next, 'climb');
  assert.strictEqual(out.text, 'Stos: master ← part-1 (#11) ← part-2 (#12)\nNa miejscu: master <- part-1\nDo przeniesienia: part-1 ← part-2\nOstrzeżenia:\n- 2 commits of part-1 are already in master');
  assert.deepStrictEqual(calls[0].slice(0, 2), ['restack.cjs', '--action=plan']);
  assert.ok(calls[0].includes('--preflight=yes') && calls[0].includes('--stack=part-2'));
  const kept = JSON.parse(fs.readFileSync(rr.runFileOf(project), 'utf8'));
  assert.deepStrictEqual([kept.stack, kept.base, kept.planned], ['part-1;part-2', 'master', true], 'the whole stack, as GitHub has it');
  // --dry-run: no push, no gate, and nothing follows.
  const dry = rr.plan({ project, raw: 'part-2 --dry-run', language: 'Polish' }, { run });
  assert.strictEqual(dry.next, 'stop');
  assert.ok(calls[1].includes('--push=no') && calls[1].includes('--gate=no'));
  assert.match(dry.text, /--dry-run: na tym koniec/);
  // A failed preflight stops before anything moves.
  const failed = rr.plan({ project, raw: 'part-2', language: 'Polish' }, { run: () => ({ ...answer, preflight: { ok: false, checks: [] }, errors: ['preflight: user.email is not set - run: git config --global user.email "<you>"'] }) });
  assert.deepStrictEqual([failed.next, failed.text.split('\n').length], ['stop', 2]);
  assert.match(failed.text, /git config --global user\.email/);
  assert.strictEqual(rr.plan({ project, raw: '', language: 'Polish' }, { run }).next, 'stop', 'no branch: the skill says what it needs');
  assert.match(rr.plan({ project, raw: 'solo', language: 'Polish' }, { run: () => ({ stack: ['solo'], base: '', prs: {}, ok: [], broken: [], warnings: [], errors: [] }) }).text, /bez pull requesta/);
});

test('what follows a climb is decided from its last part', () => {
  const of = (parts, over = {}) => rr.decide({ stack: ['part-1', 'part-2'], base: 'master', prs, parts, waiting: [], warnings: [], errors: [], ...over });
  assert.strictEqual(of([part('part-1'), part('part-2', { status: 'noop' })]).next, 'summary');
  const conflict = of([part('part-1'), part('part-2', { status: 'conflict', conflictFiles: ['a.ts'], conflictCount: 3, agentPrompt: 'C:\\p\\part-2-restack-agent-prompt.md' })]);
  assert.strictEqual(conflict.next, 'agent');
  assert.deepStrictEqual([conflict.agent.subagent_type, conflict.agent.fallback, conflict.agent.run_in_background], ['doh:pipeline-worker', 'general-purpose', true]);
  assert.match(conflict.agent.prompt, /^Your complete instructions are in the file C:\/p\/part-2-restack-agent-prompt\.md\. .*You resolve the conflicts of moving branch part-2 \(pull request #12\) onto its landed parent part-1, bring its gate green, push/);
  assert.match(of([part('part-2', { status: 'gate-red', mode: 'adapt', agentPrompt: '/p.md' })]).agent.prompt, /You adapt after moving branch part-2/);
  const noBrief = of([part('part-2', { status: 'conflict', agentPrompt: null, agentPromptErrors: ['Missing value for FILES'] })]);
  assert.deepStrictEqual([noBrief.next, /Missing value for FILES/.test(noBrief.text)], ['summary', true]);
  const red = of([part('part-2', { status: 'gate-red', worktree: '/w', redSteps: [{ label: 'lint', errorsPath: '/c/lint.errors.txt' }] })]);
  assert.deepStrictEqual([red.next, red.text], ['summary', 'part-2: gate czerwony po przeniesieniu - worktree zostaje: /w\n- lint: /c/lint.errors.txt']);
  assert.match(of([part('part-2', { status: 'gate-timeout', timedOutSteps: [{ label: 'unit tests', logPath: '/c/test.log' }] })]).text, /--resume.*\n- unit tests: \/c\/test\.log/);
  assert.match(of([part('part-2', { status: 'push-rejected' })]).text, /push odrzucony/);
  const lost = of([], { errors: ['The main checkout\'s node_modules disappeared while removing fixpr-part-1: run npm ci'] });
  assert.deepStrictEqual([lost.next, lost.text.split('\n')[0].startsWith('node_modules Twojego checkoutu zniknął')], ['stop', true]);
  assert.strictEqual(of([], { errors: ['user.name is not set'] }).next, 'stop');
});

test('climb: the flags are the kept run\'s, and a climb after the first resumes by itself', (t) => {
  const project = tempProject(t);
  rr.plan({ project, raw: 'part-1;part-2 --no-push', language: 'English' }, { run: () => ({ stack: ['part-1', 'part-2'], base: 'master', prs, ok: [], broken: [], preflight: { ok: true }, warnings: [], errors: [] }) });
  const calls = [];
  const answers = [
    { stack: ['part-1', 'part-2'], base: 'master', prs, parts: [part('part-1'), part('part-2', { status: 'conflict', pushed: false, conflictFiles: ['a.ts'], agentPrompt: '/b.md', worktree: '/w2' })], waiting: [], warnings: [], errors: [] },
    { stack: ['part-1', 'part-2'], base: 'master', prs, resumedAfter: 'part-2', parts: [], waiting: [], warnings: [], errors: [] },
  ];
  const run = (name, flags) => { calls.push(flags); return answers[calls.length - 1]; };
  const first = rr.climb({ project, agent: '' }, { run });
  assert.strictEqual(first.next, 'agent');
  assert.ok(calls[0].includes('--preflight=no') && calls[0].includes('--push=no') && calls[0].includes('--language=English') && !calls[0].includes('--resume=yes'));
  const second = rr.climb({ project, agent: 'a1' }, { run, result: () => ({ type: 'result', resolvedFiles: ['a.ts'], commit: 'ccccccc3333' }) });
  assert.strictEqual(second.next, 'summary');
  assert.ok(calls[1].includes('--resume=yes'), 'the script adds it: nothing is retyped');
  const kept = JSON.parse(fs.readFileSync(rr.runFileOf(project), 'utf8'));
  assert.deepStrictEqual([kept.parts['part-2'].status, kept.parts['part-2'].byAgent, kept.parts['part-2'].agent.resolvedFiles], ['landed', true, ['a.ts']]);
  // The summary: one row per part, how it moved, and what CI is asked.
  const sum = rr.summary({ project, only: '' }, { run: () => ({ ok: [], broken: [], warnings: [], errors: [] }) });
  assert.match(sum.text, /^## restack - master ← part-1 \(#11\) ← part-2 \(#12\)\n- part-1 \(#11\): aaaaaaa → bbbbbbb, przeniesiona bez konfliktu, gate: zielony, wypchnięta\n- part-2 \(#12\): .* konflikt rozwiązany przez agenta: a\.ts/);
  assert.ok(!('ci' in sum), '--no-push: nothing for CI to say');
  assert.strictEqual(fs.readFileSync(sum.summaryFile, 'utf8').trim(), sum.text);
});

test('the summary names what did not land, what waits, and the gate that ran no test', () => {
  const run = {
    stack: 'part-1;part-2;part-3', base: 'master', prs, gate: 'yes', push: 'yes',
    parts: { 'part-1': part('part-1', { gate: 'green-no-tests', warnings: ['part-1 was moved on doh-fixpr/part-1: the branch is checked out in the main checkout'] }), 'part-2': part('part-2', { status: 'gate-red', pushed: false, worktree: '/w2', redSteps: [{ label: 'build', errorsPath: '/c/build.errors.txt' }] }) },
    waiting: ['part-3'], warnings: [], topErrors: [],
  };
  const text = rr.summaryText(run, { verify: { broken: [{ parent: 'part-2', child: 'part-3', command: 'git rebase --onto origin/part-2 x part-3' }] }, ci: null });
  assert.match(text, /part-1 \(#11\): .* gate: polecenia przeszły, ale żaden test jednostkowy się nie uruchomił, wypchnięta/);
  assert.match(text, /part-2 \(#12\): .* NIE wylądowała \(gate-red\), gate: zielony, nie wypchnięta\npart-2: gate czerwony po przeniesieniu - worktree zostaje: \/w2\n- build: \/c\/build\.errors\.txt/);
  assert.match(text, /Czekają, nieruszone: part-3/);
  assert.match(text, /Pary nadal nie na sobie:\n- part-2 ← part-3: git rebase --onto origin\/part-2 x part-3/);
  assert.match(text, /git pull --rebase/);
  assert.ok(text.endsWith('CI sprawdzane w tle - wynik po jego zakończeniu.'));
});

test('the arguments are refused by name', () => {
  assert.throws(() => rr.parseArgs(['--action=plan']), /plan needs --args/);
  assert.throws(() => rr.parseArgs(['--action=land']), /--action is plan, climb or summary/);
  assert.throws(() => rr.parseArgs(['--action=summary', '--only=all']), /--only takes ci/);
  assert.strictEqual(rr.parseArgs(['--action=plan', '--args=']).raw, '');
});
