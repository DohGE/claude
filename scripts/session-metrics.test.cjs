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

const skillUse = (id, skill) => assistant(id, usage(500, 0, 5), [[`${id}u`, 'Skill', { skill }]]);

test('--since sums every session that ran a doh skill since that day, and names them', (t) => {
  const s = session(t);
  const projects = path.dirname(s.dir);
  fs.appendFileSync(s.main, `${skillUse('m3', 'doh:codeReview')}\n${JSON.stringify({ type: 'user', timestamp: '2026-12-01T10:02:00.000Z', message: { content: '<command-name>/doh:fixPr</command-name>' } })}\n`);
  // A session with no doh skill, and one that is too old: neither counts.
  fs.writeFileSync(path.join(s.dir, '11111111-1111-4111-8111-111111111111.jsonl'), `${assistant('x1', usage(9000, 0, 9))}\n`);
  const old = path.join(s.dir, '22222222-2222-4222-8222-222222222222.jsonl');
  fs.writeFileSync(old, `${skillUse('o1', 'doh:restack')}\n`);
  fs.utimesSync(old, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
  const out = sm.since({ since: '2026-11-18', projects });
  assert.deepStrictEqual(out.sessions.map((x) => [x.session, x.skills]), [[s.id, ['codeReview', 'fixPr']]]);
  assert.strictEqual(out.sessions[0].project, path.basename(s.dir));
  assert.deepStrictEqual(out.totals, { sessions: 1, agents: 1, turns: 4, toolCalls: 5, input: 4, cacheRead: 33500, cacheWrite: 5100, output: 335, toolErrors: 2 });
  assert.deepStrictEqual(out.byAgent.map((a) => [a.agent, a.agents]), [['doh:codereview-walker', 1], ['main', 1]]);
  assert.deepStrictEqual(out.shell, { wait: 1, git: 1 });
  assert.strictEqual(out.refusals.length, 2);
  // One project's sessions only: the folder Claude Code keeps for that path.
  assert.strictEqual(sm.since({ since: '2026-11-18', projects, project: 'C:\\somewhere\\else' }).sessions.length, 0);
  assert.strictEqual(sm.projectFolder('C:\\Users\\me\\Desktop\\Projects\\my-app'), 'C--Users-me-Desktop-Projects-my-app');
  assert.throws(() => sm.parseArgs(['--since=yesterday']), /--since takes a date/);
  assert.strictEqual(sm.parseArgs(['--since=2026-11-18']).since, '2026-11-18');
});

test('the session-end hook leaves a doh session\'s numbers in the project, and says nothing for any other', (t) => {
  const s = session(t);
  const project = tempDir(t, 'session-metrics-project-');
  const state = tempDir(t, 'session-metrics-lean-');
  const input = { session_id: s.id, transcript_path: s.main, cwd: project };
  assert.strictEqual(sm.sessionEnd({ input, env: { DOH_LEAN_STATE_DIR: state } }), null, 'no doh skill ran in it');
  fs.writeFileSync(path.join(state, s.id), '');
  assert.strictEqual(sm.sessionEnd({ input, env: { DOH_LEAN_STATE_DIR: state } }), null, 'a folder doh keeps nothing in gets no file');
  assert.ok(!fs.existsSync(path.join(project, '.claude')));
  fs.mkdirSync(path.join(project, '.claude', 'doh'), { recursive: true });
  const file = sm.sessionEnd({ input, env: { DOH_LEAN_STATE_DIR: state }, now: new Date(2026, 11, 18, 9, 5) });
  assert.strictEqual(path.relative(project, file).replace(/\\/g, '/'), `.claude/doh/metrics/20261218-0905-${s.id.slice(0, 8)}.json`);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).totals.cacheRead, 33000);
  assert.match(fs.readFileSync(path.join(project, '.claude', 'doh', '.gitignore'), 'utf8'), /^\*\n/, 'run artifacts stay out of git');
  assert.strictEqual(sm.sessionEnd({ input: { ...input, session_id: '../x' }, env: { DOH_LEAN_STATE_DIR: state } }), null);
  assert.strictEqual(sm.sessionEnd({ input: { ...input, transcript_path: path.join(project, 'gone.jsonl') }, env: { DOH_LEAN_STATE_DIR: state } }), null);
  assert.strictEqual(sm.parseArgs(['--event=session-end']).event, 'session-end');
});
