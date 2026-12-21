'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, register, start, wait, kill, cleanup, listeners } = require('./task-processes.cjs');

const taskDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-proc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a registered dev server is stopped by its port, and the list is emptied', (t) => {
  const dir = taskDir(t);
  assert.deepStrictEqual(register({ taskDir: dir, port: 4317, what: 'ng serve' }), ['REGISTERED 4317']);
  register({ taskDir: dir, port: 3000, what: 'mockoon' });
  const stopped = [];
  const lines = cleanup({ taskDir: dir }, {
    listeners: (port) => (port === 4317 ? [1234] : []),
    stop: (pid) => { stopped.push(pid); return true; },
  });
  assert.deepStrictEqual(lines, ['STOPPED 4317 1234', 'NOT_RUNNING 3000']);
  assert.deepStrictEqual(stopped, [1234]);
  assert.deepStrictEqual(cleanup({ taskDir: dir }), ['NONE']);
});

test('a server the cleanup could not stop stays on the list for the next one', (t) => {
  const dir = taskDir(t);
  register({ taskDir: dir, port: 4317 });
  assert.deepStrictEqual(cleanup({ taskDir: dir }, { listeners: () => [55], stop: () => false }), ['STILL_RUNNING 4317 55']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'processes.json'), 'utf8')).map((p) => p.port), [4317]);
});

test('the stepper\'s own port is never a task process', () => {
  assert.throws(() => parseArgs(['register', '--task-dir=x', '--port=9999']), /stepper's/);
  assert.throws(() => parseArgs(['register', '--task-dir=x']), /--port/);
  assert.throws(() => parseArgs(['start', '--task-dir=x', '--port=4317', '--root=/w']), /--command/);
  assert.throws(() => parseArgs(['kill', '--port=4317']), /--root/);
  assert.deepStrictEqual(parseArgs(['start', '--task-dir=x', '--root=/w', '--port=4317', '--command=npm start -- --port 4317']).line,
    'npm start -- --port 4317');
});

test('a stepper that moved off 9999 is protected on the port its server.json names', (t) => {
  const session = taskDir(t);
  const dir = path.join(session, 'tasks', 't1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(session, 'server.json'), JSON.stringify({ port: 10000, pid: 1 }));
  assert.throws(() => parseArgs(['register', `--task-dir=${dir}`, '--port=10000']), /stepper's/);
  assert.strictEqual(parseArgs(['register', `--task-dir=${dir}`, '--port=10001']).port, 10001);
});

test('the listener table of each OS is read for that port only, IPv6 included', () => {
  const netstat = [
    '  TCP    [::1]:4317             [::]:0                 LISTENING       5150',
    '  TCP    127.0.0.1:43170        0.0.0.0:0              LISTENING       77',
    '  TCP    127.0.0.1:4317         127.0.0.1:50000        ESTABLISHED     88',
    '  UDP    0.0.0.0:4317           *:*                                    99',
  ].join('\r\n');
  let asked = null;
  assert.deepStrictEqual(listeners(4317, 'win32', (cmd, args) => { asked = args; return netstat; }), [5150]);
  assert.deepStrictEqual(asked, ['-ano'], 'never `-p TCP`: it hides every IPv6 listener');
  assert.deepStrictEqual(listeners(4317, 'linux', () => '42\n43\n'), [42, 43]);
  assert.deepStrictEqual(listeners(4317, 'linux', () => { throw new Error('no lsof'); }), []);
});

test('start records the port before the process exists, and refuses a taken port', async (t) => {
  const dir = taskDir(t);
  let spawned = null;
  const fake = (line, opts) => {
    spawned = { line, opts, recorded: JSON.parse(fs.readFileSync(path.join(dir, 'processes.json'), 'utf8')) };
    return { pid: 4242, unref() {} };
  };
  const lines = await start({ taskDir: dir, root: '/w/t2', port: 4317, line: 'npx ng serve --port 4317' },
    { portFree: async () => true, spawn: fake });
  assert.match(lines[0], /^STARTED 4317 4242 .*dev-server-4317\.log$/);
  assert.deepStrictEqual(spawned.recorded.map((p) => p.port), [4317], 'recorded before the spawn');
  assert.strictEqual(spawned.opts.cwd, '/w/t2');
  assert.strictEqual(spawned.opts.detached, true);
  const entry = JSON.parse(fs.readFileSync(path.join(dir, 'processes.json'), 'utf8'))[0];
  assert.strictEqual(entry.pid, 4242);
  assert.deepStrictEqual(await start({ taskDir: dir, root: '/w/t2', port: 4317, line: 'x' }, { portFree: async () => false }),
    ['PORT_TAKEN 4317']);
});

test('wait answers READY, PENDING after its slice, or EXITED with the log tail', async (t) => {
  const dir = taskDir(t);
  const log = path.join(dir, 'dev.log');
  fs.writeFileSync(log, 'compiling\nError: Cannot find module x\n');
  register({ taskDir: dir, port: 4317 }, { pid: 7, log });
  const sleep = async () => {};
  assert.deepStrictEqual(await wait({ taskDir: dir, port: 4317, timeoutMs: 1 }, { answers: async () => true, sleep }), ['READY 4317']);
  assert.deepStrictEqual(await wait({ taskDir: dir, port: 4317, timeoutMs: 1 }, { answers: async () => false, alive: () => true, sleep }),
    ['PENDING 4317']);
  assert.deepStrictEqual(await wait({ taskDir: dir, port: 4317, timeoutMs: 1 }, { answers: async () => false, alive: () => false, sleep }),
    ['EXITED 4317', 'compiling', 'Error: Cannot find module x']);
});

// The harness moves a foreground command to the background after 180 s (2026-11-16).
test('a wait slice ends before the harness moves the call to the background', () => {
  const { WAIT_SLICE_MS } = require('./task-processes.cjs');
  assert.ok(WAIT_SLICE_MS < 180 * 1000, `WAIT_SLICE_MS ${WAIT_SLICE_MS}`);
});

test('kill stops only a listener started from the task\'s own worktree', () => {
  const stopped = [];
  const lines = kill({ root: 'C:\\w\\DPXN-1-t2', port: 4317 }, {
    listeners: () => [11, 12],
    commandLine: (pid) => (pid === 11 ? 'node C:/w/DPXN-1-t2/node_modules/@angular/cli/bin/ng.js serve' : 'node C:/Projects/app/server.js'),
    stop: (pid) => { stopped.push(pid); return true; },
  });
  assert.deepStrictEqual(lines, ['STOPPED 4317 11', 'NOT_OURS 4317 12']);
  assert.deepStrictEqual(stopped, [11]);
  assert.deepStrictEqual(kill({ root: '/w', port: 4317 }, { listeners: () => [] }), ['NOT_RUNNING 4317']);
});

test('a cleanup reads the OS table once for every port, and one query names every process', () => {
  const tp = require('./task-processes.cjs');
  let calls = 0;
  const netstat = ['  TCP    0.0.0.0:4317    0.0.0.0:0    LISTENING    5150', '  TCP    [::1]:4400    [::]:0    LISTENING    6001', '  TCP    127.0.0.1:4317    0.0.0.0:0    LISTENING    5150', '  TCP    0.0.0.0:9999    0.0.0.0:0    LISTENING    7'].join('\r\n');
  const table = tp.listenersByPort([4317, 4400, 4500], 'win32', () => { calls++; return netstat; });
  assert.deepStrictEqual([...table], [[4317, [5150]], [4400, [6001]], [4500, []]]);
  assert.strictEqual(calls, 1);
  let asked = '';
  const lines = tp.commandLines([5150, 6001, 6001], 'win32', (cmd, args) => { asked = args[args.length - 1]; return '5150\tnode C:\\w\\node_modules\\ng serve\r\n6001\tnode mockoon\r\n'; });
  assert.match(asked, /ProcessId=5150 OR ProcessId=6001/);
  assert.deepStrictEqual([...lines], [[5150, 'node C:\\w\\node_modules\\ng serve'], [6001, 'node mockoon']]);
  assert.deepStrictEqual([...tp.commandLines([42], 'linux', () => '   42 node server.js --port 1\n')], [[42, 'node server.js --port 1']]);
  assert.deepStrictEqual([...tp.commandLines([42], 'linux', () => { throw new Error('no ps'); })], [[42, '']]);
});
