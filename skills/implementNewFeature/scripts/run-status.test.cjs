'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { prOpen, taskFinished, resumable, runFinished } = require('./run-status.cjs');

const sent = (extra = {}) => ({ id: 't1', step1Submitted: true, ...extra });

test('a pull request that is open ends its task, a requested or failed one does not', () => {
  assert.strictEqual(prOpen(sent({ pr: { status: 'created' } })), true);
  assert.strictEqual(prOpen(sent({ pr: { status: 'exists' } })), true);
  assert.strictEqual(prOpen(sent({ pr: { status: 'requested' } })), false);
  assert.strictEqual(prOpen(sent({ pr: { status: 'failed' } })), false);
  assert.strictEqual(taskFinished(sent({ pr: { status: 'created' } })), true);
  assert.strictEqual(taskFinished(sent({ closedAt: '2026-12-18T10:00:00.000Z' })), true);
  assert.strictEqual(taskFinished(sent({ summary: { finalStatus: 'Completed' } })), false);
});

test('a task at its summary without a pull request is still a session\'s to resume', () => {
  assert.strictEqual(resumable(sent({ summary: { finalStatus: 'Completed' } })), true);
  assert.strictEqual(resumable(sent({ summary: { finalStatus: 'Completed' }, pr: { status: 'requested' } })), true);
  assert.strictEqual(resumable(sent({ summary: { finalStatus: 'Completed' }, pr: { status: 'exists' } })), false);
  assert.strictEqual(resumable({ id: 't2', step1Submitted: false }), false, 'a form that was never sent');
  assert.strictEqual(resumable({ id: 't2', step1Submitted: false, orchestrator: { session: 's' } }), true);
});

test('a run is over once every task that was sent has its pull request, or the user closed it', () => {
  const done = sent({ pr: { status: 'created' } });
  assert.strictEqual(runFinished({ tasks: [done, { id: 't2', step1Submitted: false }] }), true);
  assert.strictEqual(runFinished({ tasks: [done, sent({ id: 't2' })] }), false);
  assert.strictEqual(runFinished({ tasks: [sent()], closedAt: '2026-12-18T10:00:00.000Z' }), true);
  assert.strictEqual(runFinished({ tasks: [{ id: 't1', step1Submitted: false }] }), false, 'nothing was sent yet');
  assert.strictEqual(runFinished(null), false);
});
