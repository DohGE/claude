'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, knownDown, downEntry, normalUrl, show, recordDown, recordBrowser, forget, projectFile } = require('./environment.cjs');

function dirs(t) {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'environment-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const project = path.join(holder, 'project');
  const taskDir = path.join(holder, 'session', 'tasks', 't1');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  return { project, taskDir };
}

// 2026-11-27: "/version will not answer, continue" was answered once and asked for again; the
// same backend in two runs, the Chrome browser four times in one day.
test('a backend the user gave up on is kept for this run in the plan, and for every run in the project', (t) => {
  const { project, taskDir } = dirs(t);
  const run = recordDown({ taskDir, url: 'http://172.20.2.104:8096/', why: 'it will not answer, go on' });
  assert.strictEqual(run, 'BACKEND_DOWN_RECORDED http://172.20.2.104:8096/ (this run)');
  const plan = JSON.parse(fs.readFileSync(path.join(taskDir, 'validation', 'plan.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(plan), ['backendsDown']);
  assert.deepStrictEqual(knownDown({ project, taskDir }).map((e) => e.url), ['http://172.20.2.104:8096/']);
  assert.deepStrictEqual(knownDown({ project }), [], 'not the project\'s until the user says so');

  // The prepare agent's plan comes later and keeps it; a second record of one URL replaces the first.
  fs.writeFileSync(path.join(taskDir, 'validation', 'plan.json'), JSON.stringify({ ...plan, devServer: { command: 'x', port: 1 }, specs: [] }));
  recordDown({ taskDir, project, url: 'http://172.20.2.104:8096', why: 'never answers here' });
  const kept = JSON.parse(fs.readFileSync(path.join(taskDir, 'validation', 'plan.json'), 'utf8'));
  assert.deepStrictEqual([kept.devServer.port, kept.backendsDown.length, kept.backendsDown[0].why], [1, 1, 'never answers here']);
  assert.deepStrictEqual(knownDown({ project }).map((e) => e.why), ['never answers here']);
});

test('a known URL covers every path below it, and nothing beside it', () => {
  const known = [{ url: 'http://172.20.2.104:8096/', why: 'x' }];
  assert.ok(downEntry('http://172.20.2.104:8096/version', known));
  assert.ok(downEntry('HTTP://172.20.2.104:8096', known));
  assert.strictEqual(downEntry('http://172.20.2.104:8097/version', known), null);
  assert.strictEqual(downEntry('http://localhost:3000/', known), null);
  assert.strictEqual(downEntry('http://h/api', [{ url: 'http://h/ap', why: 'x' }]), null, 'a path, not a prefix of characters');
  assert.strictEqual(normalUrl('http://h:1/a/'), 'http://h:1/a');
});

test('the browser the user picked is offered next time, and anything remembered can be forgotten', (t) => {
  const { project } = dirs(t);
  assert.deepStrictEqual(show({ project }), { backendsDown: [], browser: null });
  assert.strictEqual(recordBrowser({ project, deviceId: 'f24500df', name: 'Browser 1' }), 'BROWSER_RECORDED f24500df');
  recordDown({ project, url: 'http://h:8096', why: 'x' });
  const seen = show({ project });
  assert.deepStrictEqual([seen.browser.deviceId, seen.browser.name, seen.backendsDown.length], ['f24500df', 'Browser 1', 1]);
  assert.strictEqual(forget({ project, browser: true, url: 'http://h:8096/' }), 'FORGOTTEN http://h:8096/, the browser');
  assert.deepStrictEqual(show({ project }), { backendsDown: [], browser: null });
  assert.ok(fs.existsSync(projectFile(project)));
});

test('the command line prints one FIXED IDENTIFIER line and refuses an incomplete call', (t) => {
  const { project, taskDir } = dirs(t);
  const run = (...argv) => spawnSync(process.execPath, [path.join(__dirname, 'environment.cjs'), ...argv], { encoding: 'utf8' });
  assert.strictEqual(run('backend-down', `--task-dir=${taskDir}`, `--project=${project}`, '--url=http://h:1', '--why=go on').stdout,
    'BACKEND_DOWN_RECORDED http://h:1 (this run, every run of the project)\n');
  const shown = run('show', `--project=${project}`);
  assert.match(shown.stdout, /^ENVIRONMENT \{"backendsDown":\[\{"url":"http:\/\/h:1","why":"go on","at":"[^"]+"\}\],"browser":null\}\n$/);
  assert.throws(() => parseArgs(['backend-down', '--url=http://h']), /needs --url, --why and --task-dir/);
  assert.throws(() => parseArgs(['remember']), /first argument/);
  assert.strictEqual(run('browser', `--project=${project}`).status, 1);
});
