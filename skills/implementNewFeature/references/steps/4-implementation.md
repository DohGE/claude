## Step 4 — Implementation (view-only)

1. Pick this task's working directory `ROOT`, once, here. A new branch starts from the
   repository's main branch `BASE`, never from whatever happens to be checked out — unless the user
   asked for another start (a branch they named, or the current one) in the requirements or since,
   and then from that. `BASE` is the first that `git -C "<PROJECT>" rev-parse --verify --quiet <name>`
   finds of: the name `git -C "<PROJECT>" symbolic-ref --short refs/remotes/origin/HEAD` gives
   without its `origin/`, `main`, `master`, then the same three under `origin/`. A branch that
   already exists is checked out as it is, with its own commits; its `BASE` is still the main
   branch found that way, the one its pull request will target.
   EVERY task works in a git worktree of its own — the first one too, and the only task of a run
   too. The project's checkout is the user's: the pipeline never switches its branch and never
   writes into it, so whatever the user has checked out, staged or left uncommitted there stays as
   it was, and their editor and dev server keep running on it for the whole run. The server and
   the bootstrap below both refuse `ROOT = PROJECT`.
   `ROOT = <parent of PROJECT>/<basename of PROJECT>-worktrees/<slug>-<taskId>`,
   where `<slug>` is the branch with `/` and non-ASCII replaced by `-`. The task id is what keeps
   the path unique: two different branches can slugify to the same string, and `worktree add`
   would then fail on an existing directory. Create it with
   `git -C "<PROJECT>" worktree add "<ROOT>" -b <branch> <BASE>`.
   When the branch already exists and is not checked out anywhere, use
   `git -C "<PROJECT>" worktree add "<ROOT>" <branch>`. When it IS checked out elsewhere — the
   project's own checkout included — go to the failure protocol with a report naming the
   conflict: never switch the user's checkout to another branch to free it.
   A fresh worktree has neither `node_modules` nor the untracked local config the app needs. Bootstrap it before spawning anything, with ONE call (Bash tool):

       node "<SKILL_DIR>/scripts/bootstrap-worktree.cjs" --root="<ROOT>" --project="<PROJECT>"

   It installs from whatever lockfile the project committed and copies across, at the same path
   relative to the root, every `.env*` file (`envFiles`) and every gitignored, untracked `*.local.*`
   config such as `proxy.<app>.local.js` (`localFiles`) — a fresh worktree has none of them, and
   the one an app's dev server reads is the one whose absence looks like an application bug in
   step 5 rather than a missing file. Do NOT do either by hand: the copier skips `node_modules`,
   build output and the run's own `.claude` folder, and a hand-rolled walk of the project finds a
   dependency's `.env.example` long before it finds the project's own.
   `errors[]` non-empty → failure protocol for step 4. `warnings[]` is not a failure: a failed or
   skipped install means step 5 cannot run the suites, and it is reported, not retried. Keep
   `installed` and say so in the summary. Playwright is unaffected: the pipeline keeps using the
   plugin's own installation in `SKILL_DIR`.
   Then ONE call for both records, `BASE` without its `origin/`:
   `node "<SKILL_DIR>/scripts/post-state.cjs" --port PORT '{"taskId":"T","root":"<ROOT>","base":"<BASE>"}' '{"taskId":"T","step":4,"status":"in_progress","activeStep":4,"progress":0}'`
   — the summary names `root`, and the pull request targets `base`.
2. Spawn the implementation agent from `references/implementation-agent.md`, per "Spawning a
   sub-agent" (`doh:pipeline-step`; `ROOT` is the one step 4 just fixed, and the root and base are posted first, so
   `task-info.cjs --render` fills `BASE` — the TDD gate compares against it). It reports progress
   itself via POST /api/state and writes code against the `doh:codeReview` checklist of each file's
   kind (its "Coding rulebook" section). A plan of more than three tasks it does not write alone:
   it hands each task, or each small group of tasks over the same files, to a fresh sub-agent of
   its own and stays the coordinator, so no context carries the whole plan's worth of code. It
   builds from what the optional steps left — spec and plan, the approved mockups, the story — and
   falls back to the requirements form for each one that did not run; its brief tells them apart by
   which files exist, so nothing about the switches goes into the prompt. It runs the specs of the
   files it changed, never the whole suite (that runs once, at the end of the pipeline), and ends
   with the project's pre-commit gate green.
3. Final JSON `{"type":"result","filesChanged":[…],"summary","deviations":[…]}` → POST
   `{"taskId":"T","step":4,"status":"completed","progress":100,"report":"<the summary, then every
   `deviations` entry on its own line>","activeStep":<the next step: 6>}`, run
   `node "<SKILL_DIR>/scripts/checkpoint.cjs" --root=<ROOT> --task=T --step=4` (a restore point
   under `refs/doh/T/step-4` that touches neither the tree nor the branch), and start the next
   step. The agent wrote the same object to `<SESSION>/tasks/T/results/step-4.json` (a split
   task: one `step-4-part-<n>.json` per part) — the final summary is built from those files
   (`post-result.cjs summary`), `features` and deviations included, so keep nothing of it past
   this POST; the path list never enters your context at all.
   `deviations` is the agent's only channel for what it had to do differently — a plan step it
   replaced, a mockup that overrode the plan, a rulebook its worktree never received because the
   project had not committed it, a file the TDD gate listed that needs no spec. Nothing else in the
   run reports any of that, so an orchestrator that parses the field and drops it hides exactly the
   part a reviewer needs. `error` → failure protocol.
4. Split task — only when step 1's `taskSplit` is not empty, else skip this point. Ask
   `node "<SKILL_DIR>/scripts/task-info.cjs" --port=PORT --task=T` once: its `split` holds the
   parts (`lines`, one per part, in order — a heading line above a numbered list is not a part),
   their count `parts` = `N`, the form's `branch`, and the exact commands this task needs
   (`split.commands`). Part `n`'s branch is `<branch>-part-<n>`. Point 1 then creates the worktree
   on `<branch>-part-1` (the slug is that branch's) and POSTs `{"taskId":"T","branch":"<branch>-part-1"}`
   with its records.
   Point 2 runs once per part, in order: the prompt of part `n` adds, after the brief, "Implement
   ONLY part n of N: <its line>. Parts 1..n-1 are already committed on this branch; the parts after
   it are not yours — leave them out even where the plan describes them. This part is a pull
   request of its own: it must pass lint, typecheck, unit tests and build WITHOUT the parts after
   it. Write your result object to `<SESSION>/tasks/T/results/step-4-part-<n>.json`."
   After EVERY part reports its result, the last one too:
   a. **The part's gate** — every part is its own pull request, so it must be green on its own, and
      this is the one moment the working tree IS that part: run `split.commands.partGate` (the
      project's lint, typecheck, unit tests and build over what the part changed; in the
      background when the project's build is slow). A `failed` step → SendMessage the part's
      agent `Part n does not pass the project's gate on its own: <step> — <errorsPath>. Fix it and
      report again.` (a FIXED IDENTIFIER, English verbatim) and run the gate again on its next
      result; red a third time → failure protocol with the paths. A step the project has no
      command for is `skipped`, never failed.
   b. `git -C "<ROOT>" add -A`, `git -C "<ROOT>" commit -m "<commitMessage> (part n/N)"` (never
      `--no-verify`; a refused commit goes to the failure protocol with the hook's output) — the
      subject's ` (part n/N)` suffix is how the fixes find their part, so it is exactly that.
   c. For `n` < `N`: `git -C "<ROOT>" checkout -b <branch>-part-<n+1>` and POST
      `{"taskId":"T","branch":"<branch>-part-<n+1>"}`.
   Point 3 posts once, after the last part, with every part's summary and deviations, each prefixed
   `Part n:`.
   A failed step 4 of a split task cannot be skipped (the server refuses it): the parts not built
   yet would never exist, and every later step counts on all of them.
   Every fix after this — the code review (step 6), validation (step 5), the final code review
   (step 9) — is AMENDED into the part whose lines it touches, never committed on its own.
   The reviews run `doh:codeReview staged`, which reviews only what the index holds over HEAD —
   nothing, once every part is committed. So right BEFORE spawning the agent of step 6 or 9, run
   `split.commands.stageAll`:

       node "<SKILL_DIR>/scripts/split-fixups.cjs" --root="<ROOT>" --base="<BASE>" --branch="<branch>" --parts=N --stage-all

   → `STAGED_ALL <files>`: HEAD is detached at the commit part 1 starts from, the index and the
   working tree untouched, so the review sees the whole feature, every part, as one staged
   change, exactly like an unsplit task. No branch moves. `FIXUPS_KEPT <reason>` → failure
   protocol for that step. Then, as each of steps 6, 5 and 9 ends — completed, failed or skipped —
   run `split.commands.fixups`, ONE call:

       node "<SKILL_DIR>/scripts/split-fixups.cjs" --root="<ROOT>" --base="<BASE>" --branch="<branch>" --parts=N

   It first puts HEAD back on `<branch>-part-<N>` (the index holds the fixes over it), then
   gives every staged hunk to the latest part that wrote the lines it changes (`git blame`; an
   inserted line goes with the line above it, a line older than the task with the latest part
   that touched the file, else the last part; a NEW file with the earliest part one of whose
   fixes names it — an import, a templateUrl — else the last part), rebuilds each part's commit with its
   own fixes — the part's own message and author, as `git commit --amend` would — and moves
   every `<branch>-part-<n>` onto it. One line, a FIXED IDENTIFIER:
   `FIXUPS_APPLIED {"<part>":<hunks>}`, `NOTHING_STAGED`, or `FIXUPS_KEPT <reason>` — HEAD is on
   `<branch>-part-<N>` with the fixes still staged on it: say so in the step's report; never move
   them by hand. Validation (step 5) needs no `--stage-all`: it runs the suites on the working
   tree, which already is the whole feature.
   A fix folded into an earlier part can break that part on its own while the whole feature stays
   green — it may need something only a later part adds. So after the fix-ups of the task's LAST
   step, and again before its pull requests, every part is proven by itself
   (`split.commands.verifyParts`; `references/steps/9-final-code-review.md` point 4, and
   `final-summary.md`): a part verified green is not run again until its tree moves.
   The step files of 6, 5 and 9 name each of these calls where it runs — a session that resumed
   the run finds them there, or in `task-info.cjs`, without this file.
5. Stop what the step left running: `node "<SKILL_DIR>/scripts/task-processes.cjs" cleanup --task-dir="<SESSION>/tasks/T"` (`NONE` is the usual answer).
