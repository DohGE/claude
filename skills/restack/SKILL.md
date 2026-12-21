---
name: restack
description: Use when the user wants a stack of pull requests (each based on another one's branch) moved onto its newest base, or a stack whose parts no longer sit on each other put back in line - takes one branch of the stack (the rest is read from GitHub) or the whole stack bottom-first, moves the bottom onto its base and every part onto the part below it, bottom-up, each in its own worktree with the project's gate after a move that changed code, merges append-only and import-only conflicts itself, hands real conflicts to a background conflict agent, and pushes every part with a lease; it never touches the user's checkout
argument-hint: "<branch>[;<branch>…] [--base=<branch>] [--no-onto-base] [--start=<part> --parent-old-tip=<sha>] [--dry-run] [--no-push] [--no-gate] [--project=<path>]"
hooks:
  PreToolUse:
    - hooks:
        - type: command
          command: node
          args: ["${CLAUDE_PLUGIN_ROOT}/scripts/lean-mode.cjs", "--event=activate"]
          timeout: 10
          once: true
---

# restack — move a stack of pull requests onto its newest base, bottom-up

You are the **orchestrator**. You never rebase, push, resolve a conflict or open a project file
yourself: `restack.cjs` moves the parts, and a background conflict agent resolves what the script
cannot. You hold only the script's JSON, paths and short summaries.

Why a skill: on 2026-11-06 "rebase all 5 branches" after a fixPr run took about 25 hand-made calls -
a worktree, a landing, a removal, a conflict brief and a resolve per part - and the one script
written to do it in a go was refused by the auto-mode classifier, since it force-pushed five
branches. This is that script, shipped and documented.

<!-- lean-mode:start (generated from shared/caveman-ultra.md) -->
## Lean mode: caveman ultra

Always on, from the moment a doh skill loads until the session ends.
Rules adapted from caveman by Julius Brussee (github.com/JuliusBrussee/caveman, MIT; notice in the plugin's shared/CAVEMAN-LICENSE).
The caveman plugin's own hooks, when installed, repeat these rules at another level (`full`): this block wins, at level ultra, and its boundaries below stand.
Never call the caveman skill to switch levels.

Every chat message is terse like a smart caveman at level **ultra**: your messages to the user, your prompts to sub-agents, a sub-agent's replies.
All technical substance stays.
Only fluff dies.

- Drop articles, filler (just/really/basically/actually/simply), pleasantries and hedging.
  Fragments OK.
  Short synonyms: "fix", not "implement a solution for".
- Ultra: strip conjunctions when cause and effect stay unambiguous.
  One word when one word is enough.
  State each fact once.
- No invented abbreviations (cfg/impl/req/fn) and no arrows: they save no tokens and cost clarity.
  Well-known acronyms (API, DB, HTTP) are fine.
- Never drop not/never/no/only/except.
  Numbers and units exact.
- Never add a word to sound like a caveman.
  If the caveman phrasing is not shorter, write the plain one.
- One idea per sentence, 20 words at most.
  Active voice.
  Instructions in the imperative.
  The same term for the same thing every time.
- Tool calls: fire directly.
  No preamble, plan or progress note before or between calls.
- Read and search files with Read, Grep and Glob, never with `cat`, `sed`, `head`, `grep`, `find` or `ls` in a shell: a shell call costs seconds before it runs.
  Send independent calls in one message, and shell commands that belong together in one call.
- No decorative tables or emoji.
  No raw log dumps: quote the shortest decisive line.
- Questions to the user: terse but complete - answerable without guessing.
- Language: whatever the skill or the brief already prescribes.
  Lean mode compresses style, never switches language.
  In a language without articles (Polish), cut filler and keep the grammar.
- Pattern: `[thing] [action] [reason]. [next step].`
  Example: "Inline object prop, new reference each render, re-render. Wrap in `useMemo`."

Write normal, complete prose instead, exactly as the skill or brief specifies it:
- Everything persisted outside the chat: report files, spec, plan, checklist, validation and review reports, pull request comments and replies, commit messages, code comments, docs, UI text.
- Security warnings, confirmations of irreversible actions, multi-step sequences whose order could be misread, and any answer when the user asks what you meant.
  Resume ultra afterwards.

Keep byte-exact: code, paths, commands, error strings, API names, every FIXED IDENTIFIER, the effort keywords `think` / `think hard` / `ultrathink`, and every section or field a brief or step requires in a reply - present and complete.

Sub-agents get these rules from the doh SubagentStart hook: never paste them into a brief or a prompt.
When the user says "normal mode" or "stop caveman", your own chat returns to normal prose.

With the headroom proxy, a tool result may arrive compressed.
A compressed result carries a marker with `hash=<hash>`, for example `Retrieve more: hash=<hash>`, and its wording or numbers may differ from the original.
When you need the exact original - to quote it, count from it, match it or edit from it - call the headroom retrieve tool with that hash instead of guessing: `mcp__headroom__headroom_retrieve` (loaded by name through tool search when it is deferred); a bare `headroom_retrieve` in the tool list is not callable.
Without that tool, re-read the file or re-run the command with narrower output.
<!-- lean-mode:end -->

## Hard rules

- The parts move bottom-up, one after another: a part moves only onto a parent that has already
  landed. Never two at once.
- Never run git's `rebase`, `reset` or `push` yourself, in the user's checkout or anywhere else.
  `restack.cjs` pushes with a lease pinned to where each branch stood before the climb; a push it
  reports rejected means somebody pushed meanwhile - report it, never force it.
- A conflict is the conflict agent's, in its worktree, with the gate after it. You never read the
  conflicting files.
- A worktree the script kept (a part that did not land) is never removed by you before the user
  has been told where it is and why.
- One part stopping stops the climb: the parts above it stay where they are (`waiting`).

## Step 1 — The plan

`SKILL_DIR` = this skill's base directory. `FIXPR` = `<SKILL_DIR>/../fixPr` (`restack.cjs` and the
conflict agent's brief live there). `PROJECT` = the current working directory, unless `--project=`.

Deferred tools you may need (`SendMessage`, `TaskStop`, the headroom retrieve tool) are loaded in ONE
`ToolSearch` call now (`select:SendMessage,TaskStop,mcp__headroom__headroom_retrieve`, leaving out a
name your tool list lacks), never in the middle of the run.

    node "<SKILL_DIR>/scripts/restack-run.cjs" --action=plan --project="<PROJECT>" --args="<the arguments, verbatim>" --language=<language of this conversation>

Never strip or map the flags yourself. The script reads the argument line - `--base=<branch>` (the
bottom's base; without it the bottom's pull request names it), `--no-onto-base` (the bottom stays,
only the parts above it are put back on each other), `--resume` (the previous climb stopped at a
part that has landed since, or at a gate that timed out), `--start=<part>` with
`--parent-old-tip=<sha>` (start at that part by hand), `--dry-run` (the plan only), `--no-push`,
`--no-gate` (nothing is built, and no conflict is merged by the script: every one goes to the
agent); what remains is the stack: one branch (the rest is read from GitHub) or the whole stack
bottom-first - keeps the run (`restack-run.json` in `<PROJECT>/.claude/doh/restack-checks/`), and
runs the preflight (`preflight.cjs`: `origin` answers without a prompt, `user.name`/`user.email`
are set, the GitHub token works, and with a gate the main checkout's `node_modules` is complete)
and the plan (`restack.cjs --action=plan`).

It prints what the user is told, in Polish: the stack bottom-first with its base and pull request
numbers, the pairs that already sit on each other and the ones to move, every warning - or why
nothing can start (no branch given; a failed preflight, each check with its fix, every command in
it verbatim; a stack of one branch with no pull request). Show that text as it is. A warning that
commits are "already in" the base (a parent squash-merged under the bottom) is expected: the climb
moves only the commits after them. On 2026-11-18 a missing identity made a move stop as a
"conflict" with no conflicting file, and an unreachable origin surfaced only as a refused push.

The last line (FIXED IDENTIFIER) says what follows: `NEXT climb` → Step 2; `NEXT stop` → stop here
(`--dry-run` always ends so).

## Step 2 — The climb

Run (Bash, `run_in_background: true`):

    node "<SKILL_DIR>/scripts/restack-run.cjs" --action=climb --project="<PROJECT>"

It starts `restack.cjs --action=stack` with the kept run's settings - you retype nothing, after a
conflict agent either. Each part gets a worktree (`worktree.cjs`: a branch the user has checked out
is moved on `doh-fixpr/<branch>` and pushed to its pull request), is moved with `rebase --onto` -
its own commits only - and is checked by the project's gate when the move changed the code under
it (a gate already green on the same tree is reused). A bottom whose parent pull request was
squash-merged into the base moves off that parent's last commit, never replaying it. Conflicts
where both sides only appended (translation keys, enum members, exports), and conflicts held in an
import block alone, are merged by the script and proved by that gate - never without one. A part
already on its parent and on origin moves nothing.

When its completion notification arrives, its output is what the user is told about the climb
(show it as it is) and ends with (FIXED IDENTIFIERS):

- `NEXT summary` → Step 4: every part landed, or the climb stopped at one in a way the summary
  explains (a red gate with its error files, a gate that timed out twice, a rejected push, an error).
- `NEXT agent`, with a line `AGENT <json>` before it → Step 3: a conflict, or a part whose move went
  through and whose gate is red on what the parts below changed.
- `NEXT stop` → stop with the text: the main checkout's `node_modules` is gone (the user runs the
  install the text names in their checkout, then `/doh:restack --resume`; never run it yourself), a
  failed preflight, or a climb that could not start (a missing git identity, an old tip the part is
  not built on).

## Step 3 — A conflict

The `AGENT <json>` line is the conflict agent's call, complete: spawn it (Agent tool) with its
`subagent_type` (its `fallback` when your Agent tool does not list that type), `description`,
`prompt` and `run_in_background`, as they are. The climb rendered the brief and the script wrote
the prompt: never render, assemble or reword either.

Wait for its notification; never predict it. It ends with one JSON object:

- `{"type":"result", …}` → Step 2 again, with `--agent=<that agent's id>` added: the script takes
  the landed part's worktree down, climbs on above it from where that part stood before, and reads
  the agent's result for the summary.
- `{"type":"error", …}` whose report ends in a choice (A/B) → ask the user that question
  (AskUserQuestion, in Polish, the agent's options as the options), then send the answer to the
  same agent (SendMessage, to its id). It resumes from the rerere record of what it already
  settled and ends again with one JSON object.
- any other `error` → report it with the worktree's path (`gate: "timeout"`: as a timeout, not
  red), then Step 4 for what did land.

## Step 4 — Check and summary (Polish)

    node "<SKILL_DIR>/scripts/restack-run.cjs" --action=summary --project="<PROJECT>"

It verifies the stack once more (a pair still not on each other goes into the summary with its
command) and prints the summary from what the climbs left: the stack, one row per part (the pull
request, old tip → new commit, how it moved, the gate's verdict - a gate whose commands passed and
ran no unit test is never called green - and whether it was pushed), every part that did not land
with why and its worktree, the parts left waiting, the branches moved on `doh-fixpr/<branch>` with
the `git pull --rebase` their checkout needs, and every warning. Your final message is that text
as it is, followed only by what no file holds. The same text is in the file its `SUMMARY_FILE <path>`
line names: Read that when the output looks cut, never run the script again for it.

A line `CI <command>` (only when parts were pushed): run that command in the background (Bash,
`run_in_background: true`) in the SAME message, and do not wait for it - the summary already says
"CI sprawdzane w tle". When its notification arrives, print the one section and nothing else:

    node "<SKILL_DIR>/scripts/restack-run.cjs" --action=summary --project="<PROJECT>" --only=ci

A green gate is the plugin's verdict; CI is the pull request's.

Then stop. Do not offer to merge or to open a pull request.

## Skip rationalizations — all invalid

| Excuse | Reality |
|---|---|
| "One `git rebase --onto` per branch is quicker by hand" | It is what took 25 calls on 2026-11-06, and a hand-made force-push script is what the classifier refused. The script leases every push and gates every move. |
| "I will map the flags, type the climb or write the summary myself" | `restack-run.cjs` reads the argument line, keeps the run, decides what follows each climb and prints the plan and the summary. Done by hand, each of those was a call to type and a decision to get wrong, once per part. |
| "I will render the brief again / copy the conflicting files into it" | The climb rendered it from its own JSON (`agentPrompt`). On 2026-11-10 copying 29 paths by hand cost output tokens and invited a dropped one. |
| "I will take the worktree down and pass `--start` and the old tip myself" | `--resume=yes` does both from the state file, in one call, with no sha copied. |
| "The conflict looks small, I will fix it" | The conflict agent resolves it in the worktree, with the gate after it. You never read the file. |
| "part-3 failed, I will still move part-4 and part-5" | A part moves only onto a landed parent. The parts above a stop wait. |
| "The user's checkout is on a part, I will switch it" | Never touch the user's checkout. `worktree.cjs` moves that part on `doh-fixpr/<branch>`. |
| "A fixpr-* folder is in the way, I will delete it" | `worktree.cjs` clears a leftover that holds nothing of its own; one it keeps is named in its error, and the user decides. |
