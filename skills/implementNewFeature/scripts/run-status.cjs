'use strict';

// When a task and a run are over. "Create pull request" is the end of a task: its work left the
// run. Until 0.39 the only sign of an end was the final summary, and it was read two ways that
// both went wrong. resume-run.cjs offered a run until every task had one (or fourteen days went
// by): a run with a task dropped at step 2 was offered at every start for two weeks - nine times,
// 2026-12-03..18, and resumed by mistake once. And a task that HAD its summary but no pull request
// yet was no session's to resume: none came back for it, the server was not started again, and its
// "Create pull request" button answered nothing (2026-12-17/18).

const PR_DONE = ['created', 'exists'];

const prOpen = (task) => !!(task && task.pr && PR_DONE.includes(task.pr.status));
// Sent to its pipeline, or given a session whose form would otherwise open no other when sent.
const taskStarted = (task) => !!task && (!!task.step1Submitted || !!task.orchestrator);
// Over: its pull request is open, or the user closed it.
const taskFinished = (task) => !!task && (!!task.finishedAt || !!task.closedAt || prOpen(task));
// A task a session still has something to do for - at its summary too, until the pull request.
const resumable = (task) => taskStarted(task) && !taskFinished(task);

// A run is over when the user closed it, or every task that was sent is.
function runFinished(state) {
  if (!state || !Array.isArray(state.tasks)) return false;
  if (state.finishedAt || state.closedAt) return true;
  const sent = state.tasks.filter((t) => t && t.step1Submitted);
  return sent.length > 0 && sent.every(taskFinished);
}

module.exports = { PR_DONE, prOpen, taskStarted, taskFinished, resumable, runFinished };
