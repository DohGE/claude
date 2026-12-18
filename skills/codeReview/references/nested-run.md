# codeReview — the nested run

For an agent of a doh pipeline that RUNS a review between its own steps and never walks a file
(implementNewFeature's review steps).
This card stands in for loading the skill: such an agent keeps its context for the fixes that
follow, and what a loaded skill brought into it - `SKILL.md` (26 kB), and for a small target it
walked itself `references/walk.md` (65 kB) and the rulebook's copies - was re-read with every
call it made afterwards.
`CR` = the codeReview skill's directory: the folder above this file's.

The review is the skill's own: its context script, its walkers, its cross-file agent, its
assembly. You only start them. Never judge a file yourself, never write a part, never Read a
bundle, a brief or the file at `contextPath`.

1. **Context** (Bash tool):

       node "<CR>/scripts/review-context.cjs" --project="<the tree under review>" --args="<the run's arguments> --windows=all"

   One JSON object. `errors[]` not empty, or no `targets`: the run left no report - stop and
   report them. Keep `contextPath` and, per target, `reportPath` and `htmlReportPath`.
   `--windows=all` has every target walked by window walkers, a lone small one too.
2. **Dispatch** (Bash tool), again after every `wait`:

       node "<CR>/scripts/dispatch-plan.cjs" --context="<contextPath>"

   (add `--effort-param=no` when your Agent tool has no `effort` parameter). One JSON object
   (FIXED IDENTIFIERS):
   - `spawn` - Agent calls: every one of them in ONE message, each with exactly the fields it
     names (`subagent_type`, `description`, `prompt`, `run_in_background`, and `model` / `effort`
     only when present).
   - `wait` - the command that waits for whatever still runs: run it, then ask the script again.
     Never end your turn to wait.
   - A reply to a window or a cross-file call that is not its `… DONE` line, or a refused
     dispatch: add `--stopped=<key>` to the next call (the key opens that call's `description`).
   - `state: "assemble"` - point 3.
   - `here` or `walkYourself` not empty - this card ends there: load the skill (Skill tool,
     `doh:codeReview`) and follow its Step 3 for what they name, with the context you have.
     Never its Step 1 again.
3. **Assemble**: run the answer's `assemble` command verbatim, in ONE Bash call.
   Exit 0: the reports are written. The block it prints between `=== PODSUMOWANIE (Step 5) ===`
   and `=== KONIEC PODSUMOWANIA ===` is the run's summary - your own brief says what your final
   message is. Exit 1: load the skill and follow its `references/assembly.md`.
4. **What the fixes need**, each one call, never the rulebook's files:
   - the findings of a report, by id or severity:
     `node "<CR>/scripts/findings-for.cjs" --report="<htmlReportPath or reportPath>" [--ids=<id,…>] [--severity=<a+b>]`;
   - the text of the rules they cite, those items alone:
     `node "<CR>/scripts/rules-for.cjs" --project="<the tree>" --ids=<id#n,…>`.
