'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { parseArgs, resolveAgents, walkerFlags, afterFailure, splitParts, splitOf, info, render, DIRECTIVES, PHASES } = require('./task-info.cjs');

const agents = {
  model: 'opus', effort: 'medium',
  steps: { 3: { model: 'sonnet', effort: '' }, 4: { model: '', effort: 'low' }, 6: { model: 'opus', effort: 'low' } },
  roles: { reviewWalker: { model: 'sonnet', effort: 'medium' }, finalFixer: { model: '', effort: 'high' }, validationAuthor: { model: 'sonnet', effort: '' } },
};
const run = { sessionDir: '/p/.claude/doh/run', projectDir: '/p', language: '' };

test('every agent falls back step, then task: a role to its step first', () => {
  const r = resolveAgents(agents);
  assert.deepStrictEqual(r.steps['3'], { model: 'sonnet', effort: 'medium', directive: DIRECTIVES.medium });
  assert.deepStrictEqual(r.steps['4'], { model: 'opus', effort: 'low', directive: '' }, 'low is no directive at all');
  assert.deepStrictEqual(r.roles.reviewWalker, { model: 'sonnet', effort: 'medium', directive: DIRECTIVES.medium });
  assert.deepStrictEqual(r.roles.reviewFixer, { model: 'opus', effort: 'low', directive: '' }, 'step 6\'s own pair');
  assert.deepStrictEqual(r.roles.finalFixer, { model: 'opus', effort: 'high', directive: DIRECTIVES.high });
  assert.deepStrictEqual(r.roles.validationAuthor, { model: 'sonnet', effort: 'medium', directive: DIRECTIVES.medium }, 'the spec authors of step 5');
  assert.deepStrictEqual(Object.keys(r.roles), ['reviewWalker', 'reviewFixer', 'validationAuthor', 'finalWalker', 'finalFixer']);
  assert.match(DIRECTIVES.max, /ultrathink/);
  // A walker role with no effort of its own never inherits low from its step.
  const inheriting = resolveAgents({ model: 'opus', effort: 'medium', steps: { 6: { model: 'sonnet', effort: 'low' }, 9: { model: '', effort: 'high' } } });
  assert.strictEqual(inheriting.roles.reviewWalker.effort, 'medium');
  assert.strictEqual(inheriting.roles.reviewFixer.effort, 'low');
  assert.strictEqual(inheriting.roles.finalWalker.effort, 'high');
  assert.strictEqual(resolveAgents({ steps: { 6: { effort: 'low' } }, roles: { reviewWalker: { effort: 'low' } } }).roles.reviewWalker.effort, 'low', 'the low a user set stays');
  assert.strictEqual(walkerFlags(r.roles.reviewWalker), '--walker-model=sonnet --walker-effort=medium');
  assert.strictEqual(walkerFlags({ model: '', effort: '' }), '');
  assert.deepStrictEqual(resolveAgents({}).steps['5'], { model: '', effort: '', directive: '' }, 'inherit everywhere');
});

test('a retry hands on only the user\'s lines from after the failure', () => {
  const step = {
    status: 'in_progress',
    log: [{ time: '2026-10-29T15:00:00Z', text: 'Step failed' }, { time: '2026-10-29T19:00:00Z', text: 'Retry requested' }],
    chat: [
      { role: 'user', time: '2026-10-29T14:00:00Z', text: 'before' },
      { role: 'agent', time: '2026-10-29T15:30:00Z', text: 'agent line' },
      { role: 'user', time: '2026-10-29T16:00:00Z', text: 'chrome fixed', attachments: ['a.png'] },
    ],
  };
  assert.deepStrictEqual(afterFailure(step), [{ text: 'chrome fixed', time: '2026-10-29T16:00:00Z', attachments: ['a.png'] }]);
  const out = info({ id: 't2', steps: [{ id: 5, ...step }], step1: { agents } }, 5);
  assert.strictEqual(out.step.userAfterFailure.length, 1);
  assert.strictEqual(out.step.droppedQuestion, undefined);
  const dropped = { id: 'backend1', text: 'Start the backend', options: ['it answers now'] };
  assert.deepStrictEqual(info({ id: 't2', steps: [{ id: 5, ...step, droppedQuestion: dropped }], step1: { agents } }, 5).step.droppedQuestion, dropped,
    'a resumed step names the question its dead agent had asked');
  assert.strictEqual(out.walkerFlags.review, '--walker-model=sonnet --walker-effort=medium');
});

test('--render fills every placeholder of the step\'s brief from the task, and names the model and the effort to spawn on', () => {
  let asked = null;
  const task = { id: 't2', root: '/w/t2', base: 'master', step1: { agents } };
  const renderer = (o) => { asked = o; return { out: o.out, errors: [], warnings: [] }; };
  const result = render(task, 9, { run, port: 9999, language: 'Polish', renderer });
  assert.strictEqual(path.basename(asked.template), 'review-agent.md');
  assert.strictEqual(path.basename(asked.out), 'final-review.md', 'never overwrites step 6\'s brief');
  assert.deepStrictEqual({ ...asked.values, SKILL_DIR: undefined }, {
    ROOT: '/w/t2', PROJECT: '/p', SESSION: path.join('/p/.claude/doh/run', 'tasks', 't2'), TASK_ID: 't2', PORT: '9999',
    SKILL_DIR: undefined, LANGUAGE: 'Polish', EFFORT: DIRECTIVES.medium, BASE: 'master', STEP: '9', STEP_NAME: 'Final Code Review',
    REVIEW_SECTION: 'Final code review', DEFAULT_RUNS: 'one run with --since-last', REPORT_FILE: 'final-review-report.md',
    WALKER_FLAGS: '--walker-model=opus --walker-effort=medium', FIXER_MODEL: 'opus', FIXER_EFFORT: DIRECTIVES.high, FIXER_EFFORT_LEVEL: 'high',
  });
  assert.deepStrictEqual([result.model, result.effort, result.skipped, result.split], ['opus', 'medium', [], null]);
  render(task, 4, { run, port: 9999, language: 'Polish', renderer });
  assert.strictEqual(asked.values.BASE, 'master');
  assert.strictEqual(asked.values.FIXER_MODEL, undefined, 'only a review brief has fixers');
  render(task, 2, { run, port: 9999, language: 'Polish', renderer });
  assert.strictEqual(asked.values.BASE, undefined, 'a brief that names no base gets none to warn about');
});

test('step 5 is rendered phase by phase: prepare and verify on the step\'s own pair, an author on its role, one brief per spec', () => {
  let asked = null;
  const task = { id: 't1', root: '/w/t1', base: 'master', step1: { agents: { ...agents, steps: { ...agents.steps, 5: { model: 'opus', effort: 'high' } } } } };
  const renderer = (o) => { asked = o; return { out: o.out, errors: [], warnings: [] }; };
  const prepare = render(task, 5, { run, port: 9999, language: 'Polish', phase: 'prepare', renderer });
  assert.deepStrictEqual([path.basename(asked.template), path.basename(asked.out)], ['validation-prepare-agent.md', 'validation-prepare.md']);
  assert.deepStrictEqual([prepare.model, prepare.effort, asked.values.BASE, asked.values.SPEC_FILE], ['opus', 'high', 'master', undefined]);
  const author = render(task, 5, { run, port: 9999, language: 'Polish', phase: 'author', spec: 'nodes-list.parallel.spec.cjs', renderer });
  assert.deepStrictEqual([path.basename(asked.template), path.basename(asked.out)], ['validation-author-agent.md', 'validation-author-nodes-list.parallel.md']);
  assert.deepStrictEqual([author.model, author.effort, asked.values.SPEC_FILE, asked.values.EFFORT], ['sonnet', 'high', 'nodes-list.parallel.spec.cjs', DIRECTIVES.high],
    'the role\'s own model, the step\'s effort it left empty');
  render(task, 5, { run, port: 9999, language: 'Polish', phase: 'verify', renderer });
  assert.strictEqual(path.basename(asked.out), 'validation-verify.md');
  const fix = render(task, 9, { run, port: 9999, language: 'Polish', phase: 'regression-fix', renderer });
  assert.deepStrictEqual([path.basename(asked.template), path.basename(asked.out), fix.effort], ['regression-fix-agent.md', 'regression-fix.md', 'high']);
  assert.deepStrictEqual(render(task, 5, { run, port: 9999, language: 'Polish', renderer }).errors, ['step 5 is rendered phase by phase: --phase=prepare|author|verify|regression-fix']);
  assert.deepStrictEqual(Object.keys(PHASES[5]), ['prepare', 'author', 'verify', 'regression-fix']);
  // A part the fix-ups of step 6 broke goes to the same fix agent, on the step's own fixer.
  const six = render(task, 6, { run, port: 9999, language: 'Polish', phase: 'regression-fix', renderer });
  assert.deepStrictEqual([path.basename(asked.template), six.errors], ['regression-fix-agent.md', []]);
  assert.strictEqual(path.basename(render(task, 6, { run, port: 9999, language: 'Polish', renderer }).out), 'review.md', 'step 6 without a phase is its review');
});

test('the language is the run\'s once it has one, and a render without any is refused', () => {
  let asked = null;
  const renderer = (o) => { asked = o; return { out: o.out }; };
  const task = { id: 't1', step1: { agents } };
  render(task, 2, { run: { ...run, language: 'Polish' }, port: 9999, language: '', renderer });
  assert.strictEqual(asked.values.LANGUAGE, 'Polish');
  render(task, 2, { run: { ...run, language: 'Polish' }, port: 9999, language: 'English', renderer });
  assert.strictEqual(asked.values.LANGUAGE, 'English', 'named outright wins');
  assert.match(render(task, 2, { run, port: 9999, language: '', renderer }).errors[0], /needs --language/);
  assert.strictEqual(info(task, 0, { run: { ...run, language: 'Polish' } }).language, 'Polish');
});

test('the parts of a split task are its lines; a numbered list under a heading is the list', () => {
  assert.deepStrictEqual(splitParts('API\nUI\n'), ['API', 'UI']);
  assert.deepStrictEqual(splitParts('Split the feature into parts:\n1. Nodes list\n2. Filters\n3) Settings'), ['Nodes list', 'Filters', 'Settings']);
  assert.deepStrictEqual(splitParts('1. Only one numbered line\nand a plain one'), ['Only one numbered line', 'and a plain one']);
  assert.deepStrictEqual(splitParts(''), []);
});

test('a split task comes with its parts, how many are built, and the exact commands around its steps', () => {
  const task = { id: 't1', branch: 'DPXN-1-part-3', root: '/w/t1', base: 'master',
    step1: { branch: 'DPXN-1', taskSplit: 'Parts:\n1. List\n2. Filters\n3. Settings', agents } };
  const asked = [];
  const git = (root, args) => { asked.push(args.at(-1)); return /part-[12]\^/.test(args.at(-1)); };
  const split = splitOf(task, run, git);
  assert.deepStrictEqual([split.branch, split.parts, split.lines, split.built], ['DPXN-1', 3, ['List', 'Filters', 'Settings'], 2]);
  assert.deepStrictEqual(asked, ['refs/heads/DPXN-1-part-1^{commit}', 'refs/heads/DPXN-1-part-2^{commit}', 'refs/heads/DPXN-1-part-3^{commit}']);
  assert.match(split.commands.stageAll, /split-fixups\.cjs" --root="\/w\/t1" --base="master" --branch="DPXN-1" --parts=3 --stage-all$/);
  assert.match(split.commands.fixups, /--parts=3$/);
  assert.match(split.commands.verifyParts, /verify-parts\.cjs" --root="\/w\/t1" --base="master" --branch="DPXN-1" --parts=3 --project="\/p" --task-dir=".*tasks.t1"$/);
  assert.match(split.commands.partGate, /checks\.cjs" --root="\/w\/t1" --out-dir=".*checks" --changed-since=HEAD$/);
  assert.strictEqual(split.commands.checkParts, `${split.commands.verifyParts} --quick`);
  // The form's branch is the stack's name even when the state only holds the last part's.
  assert.strictEqual(splitOf({ ...task, step1: { taskSplit: 'A\nB' } }, run, () => false).branch, 'DPXN-1');
  assert.strictEqual(splitOf({ id: 't1', step1: { taskSplit: '' } }, run, git), null);
  assert.strictEqual(info(task, 0, { run, git }).split.parts, 3);
});

test('the steps the user went on without are named, in route order', () => {
  const task = { id: 't1', route: [1, 2, 4, 6, 5, 9], step1: { agents },
    steps: [{ id: 5, name: 'Validation & E2E', status: 'skipped' }, { id: 6, name: 'Code Review', status: 'skipped' }, { id: 9, name: 'Final Code Review', status: 'completed' }] };
  assert.deepStrictEqual(info(task, 0, { run }).skipped, ['Code Review', 'Validation & E2E']);
  assert.deepStrictEqual(render(task, 9, { run, port: 9999, language: 'Polish', renderer: (o) => ({ out: o.out }) }).skipped, ['Code Review', 'Validation & E2E']);
});

test('parseArgs refuses a render it cannot fill', () => {
  assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--render']), /--step/);
  assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--render', '--step=5']), /phase by phase: --phase=prepare\|author\|verify\|regression-fix/);
  assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--render', '--step=5', '--phase=author']), /--spec=/);
  assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--render', '--step=5', '--phase=author', '--spec=../x.spec.cjs']), /--spec=/);
  assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--render', '--step=6', '--phase=verify']), /step 6 has no phase verify/);
  assert.strictEqual(parseArgs(['--port=9999', '--task=t1', '--step=5', '--render', '--phase=verify']).language, '', 'the run may hold the language');
  assert.strictEqual(parseArgs(['--port=9999', '--task=t1', '--step=9', '--render', '--phase=regression-fix']).phase, 'regression-fix');
});

test('every brief the pipeline renders gets every placeholder it holds, and none it does not', () => {
  const { renderFile } = require('../../../scripts/render-agent-prompt.cjs');
  const os = require('node:os');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-info-'));
  try {
    const task = { id: 't1', root: '/w/t1', base: 'master', step1: { agents } };
    const here = { run: { sessionDir: dir, projectDir: '/p', language: '' }, port: 9999, language: 'English', renderer: renderFile };
    const renders = [2, 3, 4, 6, 7, 8, 9].map((step) => [`step ${step}`, render(task, step, here)]);
    for (const phase of ['prepare', 'verify']) renders.push([`step 5 ${phase}`, render(task, 5, { ...here, phase })]);
    renders.push(['step 5 author', render(task, 5, { ...here, phase: 'author', spec: 'nodes.spec.cjs' })]);
    for (const step of [5, 6, 9]) renders.push([`step ${step} regression-fix`, render(task, step, { ...here, phase: 'regression-fix' })]);
    for (const [name, result] of renders) {
      assert.deepStrictEqual(result.errors, [], name);
      assert.deepStrictEqual(result.warnings, [], `${name}: a value nobody used is what a renamed placeholder looks like`);
      assert.ok(fs.statSync(result.out).size > 1000, name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a part line that names its own branch or commit message gives them, word for word', () => {
  const { partNames, splitOf: split } = require('./task-info.cjs');
  assert.deepStrictEqual(partNames([
    'branch DPXN-11921 z feat(DPXN-11921): Add VM table view for Nutanix RRP job instance - obejmuje tabelkę vm view dla nutanixa',
    'restart DPX z commit message feat(DPXN-12098): Restart DPX oraz na branchu DPXN-12098-part-1',
    'feat(DPXN-12096): Certificates',
    'Filters and column settings of the nodes list, each on its own branch',
    'log level toggle, commit fix(ui)!: Toggle, on branch `feature/log-level`',
  ]), [
    { branch: 'DPXN-11921', message: 'feat(DPXN-11921): Add VM table view for Nutanix RRP job instance' },
    { branch: 'DPXN-12098-part-1', message: 'feat(DPXN-12098): Restart DPX' },
    { message: 'feat(DPXN-12096): Certificates' },
    {},
    { branch: 'feature/log-level', message: 'fix(ui)!: Toggle' },
  ]);
  const task = { id: 't1', root: '/w/t1', base: 'master', step1: { branch: 'DPXN-1', taskSplit: '1. API on branch DPXN-2\n2. UI' } };
  assert.deepStrictEqual(split(task, null, () => false).names, [{ branch: 'DPXN-2' }, {}]);
  assert.strictEqual(split({ ...task, step1: { branch: 'DPXN-1', taskSplit: 'API\nUI' } }, null, () => false).names, undefined, 'no names, no key');
});

test('a rendered brief is a line of the step\'s log: which agent starts, on what model and effort', () => {
  const { startEntry } = require('./task-info.cjs');
  assert.strictEqual(startEntry(4, '', '', { model: 'opus', effort: 'high' }), 'Agent starting: Implementation (opus, effort high)');
  assert.strictEqual(startEntry(5, 'author', 'login.spec.cjs', { model: 'sonnet', effort: 'medium' }), 'Agent starting: Validation & E2E - author login.spec.cjs (sonnet, effort medium)');
  assert.strictEqual(startEntry(9, 'regression-fix', '', { model: 'inherit', effort: '' }), 'Agent starting: Final Code Review - regression-fix (inherit)');
});

test('an implementation helper gets a brief of its own: its tasks, what it reads, where its result goes and how it is spawned', () => {
  const { renderFile } = require('../../../scripts/render-agent-prompt.cjs');
  const os = require('node:os');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-info-helper-'));
  try {
    const session = path.join(dir, 'tasks', 't1');
    fs.mkdirSync(path.join(session, 'generated-mockups'), { recursive: true });
    for (const name of ['plan.md', 'spec.md', 'generated-mockups/manifest.json']) fs.writeFileSync(path.join(session, name), 'x');
    const task = { id: 't1', root: '/w/t1', base: 'master', step1: { agents } };
    const here = { run: { sessionDir: dir, projectDir: '/p', language: '' }, port: 9999, language: 'Polish', renderer: renderFile, phase: 'helper' };
    const first = render(task, 4, { ...here, tasks: [4, 5], buildsOn: 'Task 3 left src/app/nodes/nodes.service.ts with scan(): Observable<Scan>.' });
    assert.deepStrictEqual([first.errors, first.warnings], [[], []]);
    assert.strictEqual(path.basename(first.out), 'implementation-helper-4-5.md');
    const slash = (p) => p.replace(/\\/g, '/');
    assert.strictEqual(slash(first.resultFile), `${slash(session)}/results/helper-4-5.json`);
    assert.deepStrictEqual([first.subagentType, first.fallback, first.runInBackground, first.model, first.effort], ['doh:pipeline-worker', 'general-purpose', true, '', 'low'],
      'no model: a helper runs on the coordinator\'s');
    assert.strictEqual(first.prompt, `Your complete instructions are in the file ${slash(first.out)}. Read it in full with the Read tool before doing anything else, then follow it exactly. It is already resolved: every path it names is final. You implement Task 4 and Task 5 of the plan and end with the single JSON object it specifies.`);
    assert.match(first.wait, /wait-part\.cjs" --path=".*results\/helper-4-5\.json" --agent=<agentId>$/);
    const brief = fs.readFileSync(first.out, 'utf8');
    assert.match(brief, /`### Task 4`, `### Task 5`/);
    assert.match(brief, /plan\.md/);
    assert.match(brief, /spec\.md/);
    assert.match(brief, /generated-mockups\/manifest\.json/);
    assert.ok(!/ui-design\.md|story\.md/.test(brief), 'only what exists is named');
    assert.match(brief, /Task 3 left src\/app\/nodes\/nodes\.service\.ts/);
    assert.ok(!/second attempt/i.test(brief));
    // A second attempt names what was red; no plan file: the tasks come with the spawn prompt.
    fs.rmSync(path.join(session, 'plan.md'));
    const again = render(task, 4, { ...here, tasks: [7], errorsPath: '/s/checks/test.errors.txt' });
    const second = fs.readFileSync(again.out, 'utf8');
    assert.match(second, /second attempt[\s\S]*\/s\/checks\/test\.errors\.txt/i);
    assert.match(second, /## Your tasks/);
    assert.match(second, /Nothing yet: yours is the first/);
    assert.deepStrictEqual(render(task, 4, { ...here, tasks: [] }).errors, ['--phase=helper needs --tasks=<n[,m…]>: the plan\'s task numbers, three at most']);
    assert.deepStrictEqual(render(task, 4, { ...here, tasks: [1, 2, 3, 4] }).errors, ['--phase=helper needs --tasks=<n[,m…]>: the plan\'s task numbers, three at most']);
    assert.deepStrictEqual(parseArgs(['--port=9999', '--task=t1', '--step=4', '--render', '--phase=helper', '--tasks=4-6', '--builds-on=a b', '--errors=/e.txt']).tasks, [4, 5, 6]);
    assert.deepStrictEqual(parseArgs(['--port=9999', '--task=t1', '--step=4', '--render', '--phase=helper', '--tasks=2,9']).tasks, [2, 9]);
    assert.throws(() => parseArgs(['--port=9999', '--task=t1', '--step=4', '--render', '--phase=helper']), /--tasks=/);
    assert.strictEqual(path.basename(render(task, 4, { ...here, phase: '' }).out), 'implementation.md', 'step 4 without a phase is the implementation agent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a render names the agent type and the whole spawn prompt; a browser role loads its tools in its first call', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-info-prompt-'));
  try {
    const session = path.join(dir, 'tasks', 't1');
    fs.mkdirSync(path.join(session, 'validation'), { recursive: true });
    const task = { id: 't1', root: '/w/t1', base: 'master', step1: { agents } };
    let asked = null;
    const here = { run: { sessionDir: dir, projectDir: '/p', language: '' }, port: 9999, language: 'Polish', renderer: (o) => { asked = o; return { out: o.out, errors: [], warnings: [] }; } };
    const slash = (p) => p.replace(/\\/g, '/');
    const pointer = (out, who) => `Your complete instructions are in the file ${slash(out)}. Read it in full with the Read tool before doing anything else, then follow it exactly. It is already resolved: every path, port and id it names is final. You are the ${who} agent of task t1, and you end with the single JSON object it specifies.`;
    const impl = render(task, 4, here);
    assert.deepStrictEqual([impl.subagentType, impl.fallback, impl.prompt], ['doh:pipeline-step', 'general-purpose', pointer(impl.out, 'Implementation')]);
    assert.strictEqual(render(task, 9, here).subagentType, 'doh:pipeline-step');
    assert.strictEqual(render(task, 2, here).subagentType, 'doh:pipeline-worker');
    const author = render(task, 5, { ...here, phase: 'author', spec: 'nodes.spec.cjs' });
    assert.deepStrictEqual([author.subagentType, author.prompt], ['doh:pipeline-worker', pointer(author.out, 'Validation & E2E - author nodes.spec.cjs')]);
    assert.strictEqual(render(task, 9, { ...here, phase: 'regression-fix' }).subagentType, 'doh:pipeline-worker');
    // The browser roles: a general-purpose agent, whose first call loads every Chrome tool at once.
    const prepare = render(task, 5, { ...here, phase: 'prepare' });
    assert.deepStrictEqual([prepare.subagentType, prepare.fallback], ['general-purpose', 'general-purpose']);
    assert.match(prepare.prompt, /^Your FIRST call, before you read anything: ToolSearch with `select:mcp__claude-in-chrome__tabs_context_mcp,[^`]*mcp__claude-in-chrome__select_browser` - ONE call/);
    assert.ok(prepare.prompt.endsWith(pointer(prepare.out, 'Validation & E2E - prepare')));
    assert.match(asked.values.CHROME_TOOLS, /^select:mcp__claude-in-chrome__tabs_context_mcp,.*select_browser$/);
    // The verify agent needs them only when the plan kept the extension.
    fs.writeFileSync(path.join(session, 'validation', 'plan.json'), JSON.stringify({ extension: 'off' }));
    const off = render(task, 5, { ...here, phase: 'verify' });
    assert.strictEqual(off.prompt, pointer(off.out, 'Validation & E2E - verify'));
    fs.writeFileSync(path.join(session, 'validation', 'plan.json'), JSON.stringify({ extension: 'on' }));
    const on = render(task, 5, { ...here, phase: 'verify' });
    assert.match(on.prompt, /^Your FIRST call, before you read anything: ToolSearch with `select:mcp__claude-in-chrome__tabs_context_mcp,[^`]*resize_window` - ONE call/);
    assert.ok(!/select_browser/.test(asked.values.CHROME_TOOLS), 'the verify agent picks no browser');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the browser roles go to doh:pipeline-browser only when DOH_BROWSER_AGENT=on; the definition holds what they use', () => {
  const fs = require('node:fs');
  const { agentTypeOf } = require('./task-info.cjs');
  assert.strictEqual(agentTypeOf(5, 'prepare', {}), 'general-purpose');
  assert.strictEqual(agentTypeOf(5, 'verify', { DOH_BROWSER_AGENT: 'on' }), 'doh:pipeline-browser');
  assert.strictEqual(agentTypeOf(5, 'prepare', { DOH_BROWSER_AGENT: 'ON' }), 'doh:pipeline-browser');
  assert.strictEqual(agentTypeOf(5, 'author', { DOH_BROWSER_AGENT: 'on' }), 'doh:pipeline-worker', 'an author drives no browser');
  assert.strictEqual(agentTypeOf(4, '', { DOH_BROWSER_AGENT: 'on' }), 'doh:pipeline-step');
  const definition = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'agents', 'pipeline-browser.md'), 'utf8');
  const tools = (definition.match(/^tools:\s*(.+)$/m) || ['', ''])[1].split(',').map((s) => s.trim());
  for (const tool of ['Read', 'Write', 'Edit', 'Grep', 'Glob', 'Bash', 'Agent', 'SendMessage', 'Skill', 'ToolSearch', 'mcp__claude-in-chrome__*']) assert.ok(tools.includes(tool), tool);
  assert.match(definition, /^name: pipeline-browser$/m);
});
