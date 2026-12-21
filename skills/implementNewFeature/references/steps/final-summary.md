## Final summary (per task)

1. `auth.json`: on success it is already gone (the last step that logs in deleted it); delete
   `<SESSION>/tasks/T/auth.json` if it still exists. After a `finish` it STAYS: the work of a failed
   task can still get its pull request, and a review or retry asked for afterwards may still have
   to log in. The server deletes every task's copy when it shuts down.
2. A split task whose last step did not prove its parts (it was skipped, or the task was finished
   early): run `split.commands.fixups` (`task-info.cjs`), so nothing stays staged outside its
   part. The parts themselves are proven before the pull requests (below), not here.
3. Write the pull request's description NOW, before the summary: "Create pull request" is the
   server's own flow (below), and no session writes anything when the button is pressed.

       node "<SKILL_DIR>/scripts/post-result.cjs" pr-source --port=PORT --task=T

   prints `{"bodies":[{"file","summary","features"}]}`: the file each description goes to —
   `pr-body.md`, and one `pr-body-<n>.md` per part of a split task (what THAT part does) — and what
   the implementation said it built, in the user's language. Write each file in ENGLISH, at most
   five sentences: what the feature does and the main changes.
   A description says what CHANGED and nothing about the run that built it: never where the
   pipeline stopped, which step was skipped or failed, what was or was not proven, a review's or a
   test run's outcome. That belongs to the summary screen; a reviewer of the code has no use for
   it. No attribution of any kind: no "Generated with Claude Code", no `Co-Authored-By`, no robot
   emoji (`create-pr.cjs` strips both kinds anyway).
   A split task, in the same go: check `split.names` (`task-info.cjs`, one entry per part) against
   the lines of the split. A part whose line names its own branch or commit message ("branch
   DPXN-11921 z feat(DPXN-11921): …", "… z commit message feat(…): … oraz na branchu …") is
   published under them; where the reading missed what the user wrote, write
   `<SESSION>/tasks/T/part-names.json` — one `{"branch":"…","message":"…"}` (either key, or `null`)
   per part, the user's words verbatim — and the flow takes that file. On 2026-12-11 three parts
   went out as `DPXN-11921-part-1..3` with `(part n/3)` titles although the form named a branch
   and a message for each, and the user had every one renamed.
4. Build and post the summary with ONE call — never compose it yourself:

       node "<SKILL_DIR>/scripts/post-result.cjs" summary --port=PORT --task=T

   It reads what every step left in `<SESSION>/tasks/T/results/` — the implementation's summary,
   features and deviations (`step-4.json`, or one `step-4-part-<n>.json` per part), validation's
   `testsSummary` / `unitSummary` / `mockupSummary` / `uxSummary` / `apiMockSummary`
   (`step-5.json`), both reviews' `reviewSummary` (`step-6.json`, `step-9.json`), the regression's
   lines and the parts' gate — and the task's own record: its branch and working directory at the
   top of `changes`, the deviations at the end of it, marked, so a reader sees at once that the
   run departed from the plan. A step that left no result says why in its section (switched off,
   skipped after it failed, did not run): no section reads as if the work was done. It works out
   `finalStatus` itself, from the steps: `Completed` on success — a FIXED IDENTIFIER —
   `Completed with skipped steps: <step names>` when the user went on without a failed step, and
   `Failed at <step name>` after a `finish`. The NAME, never the id. It prints `SUMMARY_POSTED`,
   then `finalStatus: …`, `branch: …`, `root: …`.
   `POST_FAILED <reason>` → say so and post it again once the reason is gone. It posts nothing
   while `pr-body.md` is missing or empty, or while a description speaks of the run — the reason
   quotes the sentence: rewrite that file (point 3) and post again.
   A step that runs after the summary (a review the user asked for later) ends by posting the
   summary again the same way, with its result folded in: the screen must never say a step did
   not run when it did.
5. Stage that task's changes: `git -C "<ROOT>" add -A` (already done by the review agents; verify
   with `git -C "<ROOT>" status --short`). Worktrees have their own index, so tasks never stage into each other.
6. Tell the user, in the terminal, in their language and in THREE lines at most: the final status,
   the branch and working directory, and that the details are on the summary screen. The screen
   holds every section; repeating them here only spends tokens on text the user already has.
7. Add how the work leaves the run, once: the summary screen's **Create pull request** button —
   there for a failed task too — commits T's staged changes with the step-1 commit message, pushes
   the branch and opens a pull request into the branch it was started from. That is the END of the
   task: the server then stops T's processes and removes its worktree (the branch and its commits
   stay), while it keeps running for the other tasks; the link appears on the summary. A run whose
   every task has its pull request is over and is not offered for resume again. **Shut down
   server** and **Close run** sit in the sidebar and stop every task's run: the first leaves a run
   with a task still in progress to be resumed later, the second ends it for good. By hand instead:
   `superpowers:finishing-a-development-branch` for T's branch, and `git worktree remove <ROOT>`
   AFTERWARDS, in that order: the pipeline ends with the work staged and uncommitted, and
   `git worktree remove` refuses a worktree in that state (`fatal: ... contains modified or
   untracked files`). Say plainly that `--force` is NOT the way around it — it would delete the
   feature the run just built.
8. Leave the server running — other tasks may still be on it. Do NOT kill the PID yourself. After
   the summary, T's waiter stays armed with no deadline —
   `node "<SKILL_DIR>/scripts/wait-answer.cjs" --port PORT --task T --minutes 0`, `run_in_background`
   — and you serve what it brings (the outcome of "Create pull request", "Generate Mockoon mocks",
   a message), arming it again after each, until T's pull request is open (below), `shutdown`,
   `SERVER_GONE` or `TASK_GONE`. The run ends when the user presses "Shut down server" or "Close
   run", or the server dies. Point them at the buttons rather than letting them close the
   terminal: pressing one is also what wipes every task's `auth.json`, so a run killed any other way
   leaves the credentials they typed sitting in the session directory (git-ignored, but still on
   disk) until they delete them by hand. The browser always keeps its own copy, in its storage for this project (the step-1 form
   fills itself from it) — that one is the user's to clear, with the browser's site data,
   and no shutdown touches it. Say so if they ask where their password lives.
9. On `{"kind":"summary","decision":"shutdown"}` (or `SERVER_GONE`) with T's pull request open and
   its worktree still there (`pr.worktree` starts with `kept`): try once more, Bash
   `run_in_background: true` —
   `node "<SKILL_DIR>/scripts/remove-worktree.cjs" --project="<PROJECT>" --root="<ROOT>"` →
   `WORKTREE_REMOVED <root>`, or `WORKTREE_KEPT <reason>` (uncommitted work, or git refused — say
   so; never `--force`). It unlinks every link inside the worktree first, so a `node_modules`
   linked in from the main checkout keeps its files. The branch and its commits stay. Without an
   open pull request the worktree stays: it holds the only copy of the work.

## Create pull request

The user pressed "Create pull request" on T's summary. The SERVER does all of it, with no session
needed (`pr-flow.cjs`, a process of its own): it wrote `<SESSION>/tasks/T/pr-request.json`, shows
"Creating the pull request", runs the flow with the description(s) you wrote at the summary, and
records the outcome as T's `pr` itself. You run none of its scripts, POST no `pr`, and never run
`git commit`, `git push` or a hook yourself. What you get is the outcome:

`{"kind":"summary","decision":"pr_done","taskId":"T","pr":{"status","url","urls","commit","reason","worktree"}}`

- `status` `created` or `exists` → print in the terminal: the commit, the pull request URL(s), and
  what became of the worktree — `worktree` `removed`, or `kept: <reason>` (say the reason; never
  `--force`; point 9 tries again at shutdown). T is FINISHED: arm no waiter for it. What the user
  asks for afterwards (mocks, another review, a fix) is a new task on that branch — the worktree
  this one worked in is gone.
- `status` `failed` → `reason` names the line that stopped the flow. Say it in one line and arm
  the waiter again; "Try again" on the summary runs the flow anew:
  - `pre-commit: <line>` — the project's own hook is red on the staged work and nothing was
    committed — and `part <n> does not pass <step> on its own: <line>` — nothing was pushed. A fix
    is new code no review has seen, so it is the user's call: they write it in the summary's terms
    ("fix the lint and try again") and you hand it to a regression-fix agent of step 9
    (`task-info.cjs --step=9 --render --phase=regression-fix`, the reason in its prompt), or they
    fix it themselves; then "Try again".
  - a timeout (`the pre-commit gate timed out twice …`, `PART <n> BLOCKED <step> timed out: …`) is
    not proven, not broken: never a fix agent — "Try again" runs it again.
  - `commit refused: <line>` — with `git -C "<ROOT>" stash apply --index <snapshot>` when the
    staged work was lost to the hook: pass that command on verbatim, it brings the work back.
  - `PUSH_FAILED <branch> holds other work on origin (…)` → a branch the user named exists on
    origin with commits that are not this task's; nothing was pushed. Ask the user which name the
    part takes (then `part-names.json` and "Try again").
  - `PART <n> BLOCKED its unit tests ran no test: …` is a part whose test command exited 0 without
    running one test: the part is NOT proven and nothing was pushed — never report such a part as
    passing its tests.
  - anything else (`PUSH_FAILED`, `PR_FAILED`, `PARTS_BLOCKED`, `the pull request flow was
    interrupted …`) → what already happened stands — the commit, the pushes, pull requests already
    opened — and "Try again" finds them (`NOTHING_TO_COMMIT`, `PUSHED`, `PR_EXISTS`).

Never run a refused step a second time yourself to "see the error": the flow saves every output
(`<SESSION>/tasks/T/logs/pr-flow.log` holds its lines, the scripts' own logs the rest), and a
second commit is what once dropped a task's staged work.

What the flow runs, for reading its log:

- An unsplit task: `finish-pr.cjs`. It stages, runs the project's pre-commit gate without
  lint-staged's backup stash, snapshots the tree (`refs/doh/T/before-commit`), commits — never
  `--no-verify` — proves the commit landed, pushes and opens the pull request: `COMMITTED <sha>`
  (or `NOTHING_TO_COMMIT`), `PUSHED <branch>`, then `PR_CREATED <url>` or `PR_EXISTS <url>`; or
  `PRECOMMIT_FAILED | PRECOMMIT_TIMEOUT <errorsPath>`, `COMMIT_REFUSED <log>` then `CHANGES_KEPT |
  CHANGES_RESTORED | CHANGES_LOST <snapshot>`, `PUSH_FAILED <branch> <reason>`, `PR_FAILED <reason>`.
- A split task: `finish-split-pr.cjs` opens one pull request per part — part 1 into the base, part
  `n` into `<branch>-part-<n-1>`, so each one shows only its own part's diff — and EVERY part must
  pass the project's lint, typecheck, unit tests and build on its own first: each is a pull
  request CI runs by itself. A part with no `pr-body-<n>.md` gets `pr-body.md`. It folds what is
  still staged into its part (`split-fixups.cjs`'s line; after `FIXUPS_KEPT` the rest is amended
  into the last part through the pre-commit gate), verifies every part (`verify-parts.cjs`: `PART
  <n> GREEN | RED <step>=<errorsPath> | BLOCKED <reason>`, then `PARTS_GREEN | PARTS_RED <n,…> |
  PARTS_BLOCKED <reason>`), publishes a part the form named under that name (`NAMED <n> <branch>
  <subject>`: the part's tree committed again with that message on the published part before it —
  the working branches `<branch>-part-<n>` and their `(part n/N)` subjects stay local, for the
  fix-ups), pushes every part branch with a lease (`PUSHED <branch>`) and opens the pull requests
  in order (`PR_CREATED` / `PR_EXISTS <url>` per part), stopping at the first failure.
- After a pull request: `task-processes.cjs cleanup`, then `remove-worktree.cjs` —
  `WORKTREE_REMOVED <root>` or `WORKTREE_KEPT <reason>` — and last `PR_RESULT <json>`, the record
  above, also in `<SESSION>/tasks/T/pr-result.json`.

With no server up (`SERVER_GONE`, and a `pr-request.json` left in T's folder) the same flow runs by
hand, Bash `run_in_background: true`, and prints the outcome instead of posting it:

    node "<SKILL_DIR>/scripts/pr-flow.cjs" --task-dir="<SESSION>/tasks/T"
