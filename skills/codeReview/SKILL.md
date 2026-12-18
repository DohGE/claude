---
name: codeReview
description: Use when the user wants an instruction-driven code review of git changes (current branch vs its base, staged files, a list of branches, or every file under a folder) - checks every changed file against the instruction checklist of its file kind and writes one concise Polish report per branch (interactive HTML by default, Markdown with --only-md; the walked checklists stay in it only with --with-checklist; --light skips the rules of severity low and leaves Low findings and code snippets out) with severity, real line numbers, violated rule and expected result
argument-hint: "[staged | folder <path> | <branch>[,<branch>…]] [--only-md] [--light] [--no-static] [--static-types] [--with-checklist] [--since-last] [--learn-from-prs=<n>] [--walker-model=<model|inherit>] [--walker-effort=<low|medium|high|xhigh|max|inherit>] [--parallel=<n>] [--decisions=<file>] [--inline-under=<lines>] [--project=<path>]"
hooks:
  PreToolUse:
    - hooks:
        - type: command
          command: node
          args: ["${CLAUDE_PLUGIN_ROOT}/scripts/lean-mode.cjs", "--event=activate"]
          timeout: 10
          once: true
---

# codeReview — deterministic instruction-driven review

You produce review REPORTS only: never fix code, commit, checkout or edit the reviewed project's
files. Staged mode is the single exception — its context script runs `git add .` to stage every
pending change before reviewing, the index only.

Execute every step in the current conversation; the targets this conversation walks itself, one
after another. Two things you may hand to sub-agents with the brief the script wrote: the walk of a
window of files to `doh:codereview-walker` and the cross-file pass to `doh:codereview-cross` (Step 3, Windows) — through
ONE Workflow run for every target with windows when this session has the tool (these instructions
are the opt-in it asks for), else the Agent tool — so that no conversation grows until it is
compacted and this one hears from the walk once.
Never dispatch any other sub-agent (Agent/Task/Explore) for any part of a run: not per branch, not per
file, not for a large diff, not to save time.

Coverage is non-negotiable: every file of every target, every checklist item of every applicable
instruction, on every run — violating the letter of these steps violates their spirit. Coverage and
reporting scope differ: everything is evaluated, only what the diff touched is reported (the
scope gate of `references/walk.md`).

**Run order.** This file is not in run order: what the walk of every file needs comes first, because a compaction of the session re-attaches only the head of this file.
1. Steps 1–2 run once per run, before anything else, and stand at the end of this file, after the one-time marker.
2. Step 3 has each target's files walked and every file's part written in the Step 4 format: right after Step 1 the summary's one `workflow` starts the windows of every target that has some, in the background; then this conversation walks each target without windows by the rules of `references/walk.md`.
3. The cross-file pass follows the last file: the workflow's fresh agent for a windowed target; this conversation for a target with `crossInline` (its last bundle says so); else a fresh `doh:codereview-cross` with `target.crossBriefPath`.
4. After the last target's cross-file pass, one `commands.assembleAll` — verbatim, in ONE Bash call — assembles every target and prints Step 5's summary between `=== PODSUMOWANIE (Step 5) ===` and `=== KONIEC PODSUMOWANIA ===` (FIXED IDENTIFIERS): that block, as it is, is your final message, and nothing else.
   It names the report of EVERY target (and, for several, one page linking them all): a final message without one of them is cut. The line after the block, `SUMMARY_FILE <path>` (FIXED IDENTIFIER), names a file with the same text — when the block you see looks cut or folded (an output filter drops repeated lines), Read that file and print it; never run the command again for it.
   Read `references/assembly.md` only when the command exits 1 or this conversation walked a file itself: a run whose every target the workflow finished needs nothing more of it.

After a compaction, this skill's hook names where the run stands and what to read again: continue from there, and never write a finished part anew.

Before Step 1, two things about this conversation itself:
- Deferred tools you may need (`SendMessage`, `TaskStop`, the headroom retrieve tool) are loaded in ONE `ToolSearch` call now (`select:SendMessage,TaskStop,mcp__headroom__headroom_retrieve`, leaving out a name your tool list lacks), never in the middle of the run: a later call puts the tool list anew into every turn after it.
- A conversation that already holds a long session (you were compacted before, or the work so far fills well over half of the context) says so first, in Polish, in one line: the review is cheaper and safer from a fresh session (`/clear`, then the same command). Go on only if the user says so or the run was started by a pipeline.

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

## Step 3 — Have each target walked (per target)

The rules of the walk itself — the scope, mechanical-change and behaviour-preserving gates, the points every file goes through, the part format (Step 4), the invalid rationalizations and the rulebook's addresses and plans — are in `references/walk.md` in this skill's directory, and in the system prompt of every `doh:codereview-walker`.
Read that file (Step 2) only when this conversation walks a file or makes the cross-file pass itself: a target whose windows and cross-file pass go to walkers never needs it here.

The context script has already written each target's report header to `target.reportPath` (the Step 4 header, the skipped-files line and the since-last note), and removed the parts a run of the same second left behind.
A target WITH `target.resume` continues a run that was interrupted before its assembly; the script has already checked that the target still holds the content that run reviewed, pointed `reportPath` at that run's report and kept its parts.
Every file listed in `resume.doneFiles` is finished — its part, checklist block and coverage marker are on disk — and every other file is walked with the part number it has by its position in `target.files` (a part without a coverage marker is overwritten).
`resume.drafts`, when present, lists the drafts of parts the interrupted run had written and the check had refused: such a target has no windows, and this conversation walks it (Step 2 first). When a draft's file has its turn, run `node "<SKILL_DIR>/scripts/check-part.cjs" --context="<contextPath>" --promote="<draft>"` first: a pass writes its part, and the problems it names are fixed in the draft with Edit (`references/walk.md` Step 3 point 4), without walking the file again.
The cross-file pass and the closing parts are always written anew.
A target with an empty diff (`files` empty) has no per-file parts and no cross-file pass: write its `part01` with the single line `Nie wykryto zmian do analizy.`; the assembly of every target comes at the end (`references/assembly.md`).

**Windows.** `target.windows` (a FIXED IDENTIFIER, like every key of the context JSON) cuts the files into runs of whole batches, `{ files: [first, last], brief, lastPart, model, effort }` each (`model` and `effort` only when set), sized so that one conversation walks a window without being compacted: a compaction drops every bundle read before it, and a conversation that keeps growing re-reads all of it with every response.
A window made only of files whose kind declares a `walker` setting — the models kinds (enums, interfaces, types, constants, model barrels) — carries that setting (`sonnet`, `medium`); every other window carries the run's `walker` setting: `--walker-model` / `--walker-effort`, else `sonnet` at `medium`; `inherit` for either leaves it out, which is this session's own.
The windows are independent: each walker writes the parts of its own files, in order, and the part check asks each part only for the parts before it in its window.
A target has no windows (the summary's `windows` is 0) when it is the run's only target and small enough to walk here, and for a resume with `resume.drafts`; in a run of several targets each has at least one window, so the workflow walks them all while this conversation stays small: walk it yourself — Step 2, then `target.start`, whose Reads open the first batch, in ONE message.
With windows you do not walk the files yourself. Take the first way this session has:
1. **The Workflow tool.** Right after Step 1, before you walk any target yourself, call `Workflow` ONCE with `scriptPath` and `args` exactly as the summary's `workflow` gives them (`args` as a JSON object, verbatim, never a string). One run for every target with windows — this skill's instructions are the opt-in the tool asks for, so do not ask the user again.
   A refused or failed call is never sent again, in any form: take way 2 at once.
   The workflow walks its lanes of windows at once over all its targets (a window of a later stacked part waits for the window whose verdicts it carries), starts a stopped walker once more (it skips every part on disk), lets a light walker close each target's items left open for a readable outside file (`gaps`, `GAPS DONE`), sends each target's cross-file pass to a fresh `doh:codereview-cross` as soon as that is done, and notifies you once, with `{ targets: [{ dir, windows, failed, gaps, cross }] }` (`dir` is the target's `workDir`).
   Then walk the targets without windows here, cross-file pass included; end your turn once only the workflow is left.
   The result names per target `walked` (windows done) and under `windows` only the ones that are not, and at the top `next`: the assembly command, the same line as `commands.assembleAll`.
   When the notification arrives, per target: `failed` empty and `cross` is `CROSS DONE` → done; a window in `failed` → walk it yourself (Step 2 first) from its first file without a part — each bundle's `## Dalej` names what you read next — then the cross-file pass below; any other `cross` → the cross-file pass below.
   Every target done → the assembly of all of them: run `next` (run order, point 4) — no reference to read first.
2. **The Agent tool.** Never Read the context file for its windows: ask the script what to send, and send it.
   `node "<SKILL_DIR>/scripts/dispatch-plan.cjs" --context="<contextPath>"` (add `--effort-param=no` when your Agent tool has no `effort` parameter: the calls then carry their effort line in the prompt) prints one JSON object (FIXED IDENTIFIERS):
   - `spawn` — Agent calls, every one of them in ONE message, each with exactly the fields it names (`subagent_type`, `description`, `prompt`, `run_in_background`, and `model` / `effort` only when present). The windows of every target, up to the run's lanes at once; then per target its open items (a light walker, in the foreground) and its cross-file pass (a fresh `doh:codereview-cross`).
   - `here` — the targets without windows: walk them yourself (Step 2 first, then each one's `start`), cross-file pass included, right after sending `spawn`.
   - `wait` — the command that waits for whatever still runs (`wait-part.cjs`, under three minutes; it prints `PART_READY <path>` / `PART_PENDING <path>`, FIXED IDENTIFIERS). Run it (Bash tool), then run `dispatch-plan.cjs` again: a finished window's lane goes to the next one. Never end your turn to wait: a turn ended while a walker runs is paid twice — whoever spawned this session is woken for nothing, and this conversation's context is re-read in full once its cache has expired. Only after six `wait` calls in a row with every path `PART_PENDING` end your turn, and ask the script again when a walker's reply arrives.
   - `walkYourself` — what an agent left undone: a window (walk it yourself, Step 2 first, from its first file without a part; its `brief` names the files) or a cross-file pass (`cross: true`: `references/cross-file.md`, read with its `crossBundlePath`). Then ask again.
   - `assemble` (with `state: "assemble"`) — every target is done: run it (run order, point 4).
   A walker's reply is the one line `WINDOW DONE <first>-<last>` (with ` GAPS` at its end when it left an item open for an outside file) or `WINDOW STOPPED <file>: <reason>`; the others' are `GAPS DONE` / `GAPS STOPPED: <reason>` and `CROSS DONE` / `CROSS STOPPED: <reason>` (FIXED IDENTIFIERS). A `DONE` line needs nothing: the script reads the disk.
   Any other reply to a window or a cross-file call, or a refused dispatch, means that work is NOT done: add `--stopped=<key>` to the next `dispatch-plan.cjs` call (the key opens that call's `description`, e.g. `1:w3`, `2:cross`), and it comes back under `walkYourself`.
3. **No sub-agent at all** (no Workflow and no Agent tool, e.g. this session is itself a sub-agent): walk every window yourself, in order (Step 2 first), from its first file without a part.

**The cross-file pass** follows the last file part of the target, every window done.
Under the Workflow tool it already ran; under the Agent tool `dispatch-plan.cjs` hands it out (way 2).
A walk that ends in this conversation dispatches it itself, in the message that writes the last part (the last bundle's `## Dalej` says so): a fresh conversation makes the pass better than the tail of a long walk.
A target with `crossInline` (four files or fewer, walked here) is no long walk: make its pass here, with the Reads its last bundle's `## Dalej` names in the message that writes the last part.
Without the Agent tool, or when the agent stopped, make the pass yourself: `references/cross-file.md`, read with `target.crossBundlePath` (Step 2 first).
Then the next target; after the last one, the assembly of all of them: `references/assembly.md` in this skill's directory.

You are a walker when your prompt names a brief: follow the brief and the rules of your system prompt — nothing of this step is yours.

<!-- one-time:start -->
Steps 1–2 run once per run, before Step 3.
After a compaction, the hook names what of them to read again.

## Step 1 — Build the review context

1. `SKILL_DIR` = this skill's base directory (from the skill header). `PROJECT` = the current working
   directory, unless `--project=` overrides it (point 2).
2. Hand the arguments to the context script AS THE USER TYPED THEM — it takes the flags from wherever they sit and maps the rest to the mode (nothing: the current branch against its base; `staged`; `folder <path>`; anything else: a list of branches, split on `,` and `;`). Never strip, reorder or map them yourself: a flag left among the branches was reviewed as a branch name.
   Only `--project=<path>` is yours: `PROJECT=<path>`, and it goes on the command line as `--project`, not inside `--args`.
   Everything is relative to `PROJECT`: which repository is read and — in staged mode — staged, where the reports land, and which `CLAUDE.md` and `.claude/doh/instructions/` bind.
   A caller whose work lives somewhere other than the current directory — a git worktree, e.g. a parallel implementNewFeature task — MUST pass it, or the review silently stages and reviews the main checkout instead of that caller's tree.
   What the flags do (the script validates them; `README.md` in this skill's directory has the details):
   - `--only-md` — a Markdown report instead of the HTML page.
   - `--with-checklist` — the finished report keeps every file's walked checklist; the review itself is the same either way.
   - `--light` — no rule of severity low is walked, and the report keeps no Low finding and no code snippet.
   - `--no-static` / `--static-types` — no static checks / the type-aware ones too.
   - `--walker-model=<model|inherit>`, `--walker-effort=<medium|high|xhigh|max|inherit>` — what every window walker and the cross-file agent are spawned with; without them a window walks on `sonnet` at `medium` and the cross-file agent inherits this session's. `low` is raised to `medium`.
   - `--parallel=<n>` — how many windows are walked at once over all targets, 1-8.
   - `--decisions=<file>` — what the author of the change decided on purpose; a finding that would undo one is not raised. A conversation that walks a target itself Reads the file once, with its first batch.
   - `--inline-under=<lines>` — a change of fewer changed lines makes its cross-file pass in the conversation that walked it.
   - `--windows=all` — every target with files gets window walkers, a lone small one too: the run of a pipeline agent that only dispatches (`references/nested-run.md`).
   - `--since-last` — a RE-review: only the files whose content moved since the previous review of that target. A previous review that never finished is not trusted: the script reviews what that run left unreviewed and says so.
   - `--learn-from-prs=<n>` — before the review (alone on the line: instead of it) turn what this project's reviewers said on its last `<n>` closed pull requests into review rules (point 4).
3. Run (Bash tool): `node "<SKILL_DIR>/scripts/review-context.cjs" --project="<PROJECT>" --args="<the arguments, verbatim>"`
   A double quote inside the arguments (a folder path with spaces) becomes a single quote, so the line stays one shell word.
   No arguments at all: `--args=""`.
4. The answer carries `learnFromPrs` only when `--learn-from-prs` was asked for (with `learnOnly: true` there is no review: do this point and stop):
   1. `node "<SKILL_DIR>/scripts/pr-lessons.cjs" --action=learn --project="<PROJECT>" --prs=<learnFromPrs>` fetches the review threads and renders the lessons agent's brief on them.
      `agentPrompt` null → no thread to learn from (or `errors`): say so in Polish and skip the rest of this point.
   2. Spawn one agent on it (foreground): `doh:pipeline-worker` when your Agent tool lists that type, else `general-purpose`, prompt `Read <agentPrompt> and follow it.`; it ends with `LESSONS <count> <path>`.
   3. Run the answer's `offer` command: it writes every candidate, numbered, to a file — the ones the project's rules already hold marked — with the command that adds them. Name that file in your final message. Never ask about them (AskUserQuestion) and never add one the user did not choose: only when the user answers with a wish to add them, run the command the file names (`--action=add`, with `--pick=<numbers>` for some).
      It writes them to `.claude/doh/local/pr-lessons-<group>.md`; from then on every review loads them like any project rule.
   The fixPr skill feeds the same files after each run, from the comments its agents fixed.
5. Parse the JSON from stdout — the part of the context the review uses:
   - Report every `errors[]` entry to the user immediately, in Polish.
   - No targets / exit code 1 → stop after reporting the errors.
   - Do not repeat the top-level `warnings[]` now: Step 5's summary prints every one of them, and a run told them twice (2026-11-16).
     Report them here, in Polish, only when the run ends before its assembly (no targets, a stop the user asked for).
   - The file at `contextPath` IS the context every later step calls "the context JSON"; the scripts
     and hooks read it. Its keys you use — `rulebookNotesPath`, `claudeMd`, `walker`, `workflow` (the one
     call for every target with windows, null when none has any), `commands.assembleAll` (the assembly of
     every target and the run's summary), and per target `files` and `windows`
     (counts), `parallel`, `start` (a target walked here), `crossInline`, `snapshotDir`, `revision`, `commands.assemble` (only in a context without `commands.assembleAll`),
     `reportPath`, `htmlReportPath`, `workDir`, `crossBundlePath`, `crossBriefPath`, `gapsBriefPath`, `baseBranch`,
     `baseSource`, `prNumber`, `stackTip` (a stacked target's last later part) and `stackTipRevision` (its commit: before calling a symbol unused, a target walked here asks it, `references/walk.md` Step 3), `decisionsPath` (top level, with `--decisions`), `resume`, `skipped` (a count), `staticPath` and `static` (the static checks' `static.json` - the items a linter settled, closed or printed as `STATYCZNA` in the bundles - and its one-line summary; absent with `--no-static` or no map) — are in this summary: do not Read the file, whose
     60–75 kB would stay in your context until the first compaction. Read it (Read tool, never
     `cat`) only for a key the summary lacks (`instructionsCatalog`, `checklistPlans`, a target's list of
     `files` or of `windows`).
     `targets[].resumed` true means the target continues an interrupted run (Step 3).

## Step 2 — Load the rulebook (before you walk a file yourself)

A run whose every file goes to window walkers and whose cross-file pass goes to a walker skips this step: each walker reads what it needs.
Before this conversation walks a file itself — no windows, a window that failed, a resume with drafts — or makes the cross-file pass itself, read, as parallel calls in ONE message:
1. `references/walk.md` in this skill's directory: the walk, the part format and the rulebook's addresses and plans.
2. `rulebookNotesPath`: what binds a WHOLE instruction of this run — the preamble of every instruction at least one reviewed file walks. The items themselves reach you in each file's bundle.
3. `claudeMd`, when it is not null: one more rulebook, over every file.

`rulebookNotesPath`, `instructionsCatalog`, `items` and `numberedPath` are FIXED IDENTIFIERS — never translate them: they are keys of the context JSON, and a translated key is a file never found.
Read with the Read tool, never `cat` or `grep`: a Bash result may arrive compressed, and a rule read from a compressed copy is a rule half-read.
When `projectInstructionsDir` is not null, the reviewed repo ships its own file kinds there (`<project>/.claude/doh/instructions/`), and the project's Markdown rules in `.claude/doh/local/*.md` are walked by every kind where their `applies-to` and `applies-when` let them: the script has already layered both into the plans and the bundles.
