'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const done = require('./agent-done.cjs');

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doh-agent-done-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a sub-agent that ended leaves its last message where a waiter finds it', (t) => {
  const dir = tempDir(t);
  const file = done.record({ agent_id: 'a1b2', last_assistant_message: 'WINDOW DONE 1-4' }, { dir, now: () => 1000 });
  assert.strictEqual(file, done.donePathOf('a1b2', dir));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { agent: 'a1b2', at: new Date(1000).toISOString(), message: 'WINDOW DONE 1-4' });
});

test('nothing is written for the main thread, or for a stop another hook sends back', (t) => {
  const dir = tempDir(t);
  assert.strictEqual(done.record({ last_assistant_message: 'x' }, { dir }), null, 'no agent id: the main conversation');
  assert.strictEqual(done.record({ agent_id: 'a1', last_assistant_message: 'x' }, { dir, refused: () => true }), null, 'the agent gets one more turn');
  assert.deepStrictEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test('an agent id never names a path outside the folder', (t) => {
  const dir = tempDir(t);
  const file = done.record({ agent_id: '../../x', last_assistant_message: 'y' }, { dir });
  assert.strictEqual(path.dirname(file), dir);
});

test('records older than two days are swept when a new one is written', (t) => {
  const dir = tempDir(t);
  const old = done.donePathOf('old', dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(old, '{}');
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  done.record({ agent_id: 'new', last_assistant_message: 'z' }, { dir });
  assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(done.donePathOf('new', dir))]);
});
