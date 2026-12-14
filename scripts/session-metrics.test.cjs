'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const sm = require('./session-metrics.cjs');
const { tempDir } = require('../skills/codeReview/scripts/test-helpers.cjs');

const assistant = (id, usage, uses = []) => JSON.stringify({
  type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z',
  message: { id, model: 'claude-x', usage, content: uses.map(([useId, name, input]) => ({ type: 'tool_use', id: useId, name, input })) },
});
const result = (useId, text, isError = false) => JSON.stringify({
  type: 'user', timestamp: '2026-12-01T10:01:00.000Z',
  message: { content: [{ type: 'tool_result', tool_use_id: useId, is_error: isError, content: text }] },
});
const usage = (read, write, out) => ({ input_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out });

function session(t) {
  const dir = tempDir(t, 'session-metrics-');
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const main = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(main, [
    assistant('m1', usage(1000, 100, 10), [['u1', 'Bash', { command: 'node "x/skills/codeReview/scripts/wait-part.cjs" --path=a' }]]),
    // The second line of the same response: counted once.
    assistant('m1', usage(1000, 100, 10)),
    result('u1', 'PART_PENDING a'),
    assistant('m2', usage(2000, 0, 20), [['u2', 'Bash', { command: 'git -C w status' }], ['u3', 'Read', { file_path: 'a.ts' }]]),
    result('u2', 'fatal: not a git repository', true),
    '',
  ].join('\n'));
  const subs = path.join(dir, id, 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  fs.writeFileSync(path.join(subs, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'doh:codereview-walker', model: 'sonnet', effort: 'medium', description: 'window 1/2' }));
  fs.writeFileSync(path.join(subs, 'agent-a1.jsonl'), [
    assistant('w1', usage(30000, 5000, 300), [['w1u', 'Write', { file_path: 'raport.part01.md' }]]),
    result('w1u', 'PreToolUse:Write hook error: Część raport.part01.md NIE została zapisana: nie przeszła kontroli formatu (…):\n- models#5-6: jedno OK na 2 pozycji z dowodem "(L8)" - linie [szkic L4: "x"]\n- code-quality#1: dowód OK "(L1-80)" obejmuje 80 z 120 linii pliku', true),
    '',
  ].join('\n'));
  return { dir, id, main };
}

test('a session is summed over its main conversation and sub-agents, a response counted once', (t) => {
  const s = session(t);
  const m = sm.metrics(s.main);
  assert.strictEqual(m.session, s.id);
  assert.deepStrictEqual(m.totals, { agents: 1, turns: 3, toolCalls: 4, input: 3, cacheRead: 33000, cacheWrite: 5100, output: 330, toolErrors: 2 });
  assert.deepStrictEqual(m.byAgent.map((a) => a.agent), ['doh:codereview-walker', 'main']);
  assert.strictEqual(m.byAgent[0].withRefusedPart, 1);
  assert.strictEqual(m.byAgent[0].maxContext, 35001);
  assert.deepStrictEqual(m.waiting, { turns: 1, tokensRead: 1101 });
  assert.deepStrictEqual(m.shell, { wait: 1, git: 1 });
  assert.deepStrictEqual(m.refusals.map((r) => r.what), ['jedno OK na N pozycji z dowodem "…" - linie', 'dowód OK "…" obejmuje N z N linii pliku']);
  assert.strictEqual(m.heaviest[0].description, 'window 1/2');
});

test('a session id is found under the projects folder; arguments are checked', (t) => {
  const s = session(t);
  assert.strictEqual(sm.findTranscript(s.id, path.dirname(s.dir)), s.main);
  assert.strictEqual(sm.findTranscript('nope', path.dirname(s.dir)), null);
  assert.throws(() => sm.parseArgs([]), /--transcript/);
  assert.throws(() => sm.parseArgs(['--x=1']), /Unknown argument/);
  assert.strictEqual(sm.parseArgs(['--session=abc', '--out=o.json']).out, 'o.json');
});

test('a shell command is named by what it did', () => {
  assert.strictEqual(sm.shellKind('cd w && npx jest a.spec.ts'), 'hand-run test or lint');
  assert.strictEqual(sm.shellKind('node "C:\\p\\skills\\fixPr\\scripts\\checks.cjs" --root=w'), 'gate');
  assert.strictEqual(sm.shellKind('for i in $(seq 1 30); do tail -c 100 f; done'), 'own wait loop');
  assert.strictEqual(sm.shellKind('sed -n 1,5p a.ts'), 'shell read');
  assert.strictEqual(sm.shellKind('git diff | grep x'), 'git');
});
