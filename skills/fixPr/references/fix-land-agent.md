# fixPr agent - step 6 point 4: land the commit

Read by the fix agent of `{{BRANCH}}` at step 6 point 4, once the commit exists (or the run
legitimately committed nothing). Worktree: `{{ROOT}}` | Base: `{{BASE}}` | Landing: `{{LANDING}}`
| Push: `{{PUSH}}` | Skill dir: `{{SKILL_DIR}}`

{{#if LANDING=hold}}
- `hold` — `{{BASE}}` is another open pull request's branch: do NOT rebase and do NOT
  push, and run no landing script. The orchestrator moves your commit onto `{{BASE}}` once that one
  has landed, runs the gate and pushes (restack.cjs). Report `held: true`, `rebased: false`,
  `pushed: false`, and go on with step 6 point 6. A rebase of yours here is what left part-2 on a
  part-1 that part-1's own rebase had rewritten.
{{/if}}
{{#if LANDING=rebase|keep-base}}
The landing is one script, a phase a call. It fetches, tests, rebases, undoes and pushes in the one
right order and keeps the remote state it needs itself; you act on its one line (FIXED IDENTIFIERS):

    node "{{SKILL_DIR}}/scripts/fix-land.cjs" --vars="{{CHECKS_DIR}}/brief-vars.json" --phase=<rebase|undo|push>

**1. `--phase=rebase`** - whether the commit moves onto what `{{BASE}}` holds now:

- `REBASE_NOT_NEEDED` — the branch already holds the whole base: `rebased: false`, go to the push.
{{#if LANDING=keep-base}}
- `KEPT_BASE` — other open pull requests are built on this branch, a rebase here rewrites every
  one of them, and it still merges cleanly into `{{BASE}}`: no rebase (`rebased: false`, "keeps its
  base: stacked pull requests build on it" in `summary`). Only a branch that no longer merges is
  rebased, and then the lines below apply.
{{/if}}
- `REBASED <old head> <new head>` — the base's newer commits now lie under your change: run the full
  gate (step 5, without `--tests=near`) once more. Green (or `green-no-tests`: no unit test ran, as
  in step 5) → `rebased: true`. Red → the base and your change do not fit together; `timeout` → the
  rebase is not proven. Either way run `--phase=undo` (`REBASE_UNDONE <head>`: your commit exactly
  as it was before the rebase), report `rebased: false` with the red command (or the timed-out step
  and its log) in `summary`, and go on un-rebased.
- `REBASE_CONFLICT <files>` — the script already put your commit back exactly as it was:
  `rebased: false`, the files and the reason in `summary`, and go to the push with the commit
  un-rebased. Never resolve a rebase conflict yourself - it is a merge of other people's work, not a
  review comment.
- `REBASE_SKIPPED <reason>` — nothing moved (the fetch failed, git could not say): `rebased: false`,
  the reason in `summary`.
{{/if}}
{{#if PUSH=no}}

With `{{PUSH}}` `no`, rebase all the same: the user pushes the branch as it is. No push: report
`pushed: false`.
{{/if}}
{{#if PUSH=yes}}
{{#if LANDING!=hold}}

**2. `--phase=push`** pushes `HEAD` to `origin/{{BRANCH}}`, whatever the local branch is called (a
branch the user has checked out is worked here on `doh-fixpr/{{BRANCH}}`). It retries what fails for
a moment (GitHub's `fatal error in commit_refs_rules`, a 5xx, a dropped connection) and never a
rejection. A push that replaces what origin holds - after a rebase, or after `fix-commit.cjs` folded
your changes into a commit origin already had - goes with a lease on the remote state this worktree
saw; the script decides that, never you, and it never sends a bare `--force`.

- `PUSHED <commit>` — a plain push; `PUSHED <commit> lease <sha>` — the branch's history was
  rewritten on purpose and replaced under that lease. Both: `pushed: true`.
- `PUSH_REJECTED <git's line>` — the branch moved on the remote WHILE you were working: do not
  fight it - no second rebase, no other force. Report `pushed: false` with the line in `summary` and
  leave the commit sitting on the local branch for the user.
- `PUSH_FAILED <git's line>` — the push did not go through for another reason: the same report.
{{/if}}
{{/if}}

Then go back to the brief: step 6 point 6, the report.
