# /codeReview — deterministic instruction-driven code review

Part of the `doh` plugin.
Reviews git changes against instruction checklists and writes one concise report per reviewed branch — an interactive HTML page by default, Markdown with `--only-md`.
The report carries the findings; the checklists every file was walked against stay in it only with `--with-checklist`.
Reports are always written in Polish.
Report-only: the skill writes no code and makes no commits; the sole repo side effect is `git add .` in staged mode, which stages every pending change before reviewing it.
One conversation runs the review and performs every step itself, targets one after another; the only thing it hands to a sub-agent is the walk of a window of files of a large target (see [Token cost](#token-cost)), never a branch or a single file.
Full coverage: every file in the diff and every checklist item of every instruction in that file’s plan is evaluated on every run — the reviewer never skips files or rules; only the context script excludes generated, binary and prose files.
Reporting scope is narrower than coverage: only violations carried by the lines the diff touched are reported (see [Review scope](#review-scope)).

## Usage

| Invocation | Scope |
|---|---|
| `/codeReview` | current branch vs its base — the target branch of its open PR, else the branch it was created from (see [Base branch detection](#base-branch-detection)) |
| `/codeReview staged` | all uncommitted changes (runs `git add .` first, then reviews the git index against `HEAD`) |
| `/codeReview feature/a,feature/b;hotfix/c` | each listed branch (`,` or `;` separated) vs its own detected base; one report per branch |
| `/codeReview folder src/app/user-panel` | every file currently in that folder of the working tree — no diff needed, so every line counts as changed |
| `/codeReview [target] --only-md` | any of the above, but the report stays Markdown and no HTML is rendered |
| `/codeReview [target] --with-checklist` | any of the above, but the report keeps every file's walked checklist and coverage marker (the page's **Pokrycie checklist** section), with the full text of its rule under every checklist item (on the page) or after ` — Reguła: ` on the item's line (in an `--only-md` Markdown) |
| `/codeReview [target] --light` | any of the above, but no checklist walks an item of severity `low`, the report keeps no ⚪ Low finding, and the page shows no code snippet (see [Light runs](#light-runs)) |
| `/codeReview [target] --project=<path>` | any of the above, but against the repository at `<path>` instead of the current directory |
| `/codeReview [target] --walker-model=<model>` | any of the above, but every window walker and the cross-file agent are spawned on that model (e.g. `opus`); without it a window walks on `sonnet` at effort `medium` and the cross-file agent inherits this session's, and `inherit` gives the walkers the session's too; a window of light kinds keeps its own setting (see [Token cost](#token-cost)) |
| `/codeReview [target] --walker-effort=<low\|medium\|high\|xhigh\|max>` | any of the above, but every walker is spawned with that effort |
| `/codeReview [target] --static-types` | any of the above, and the type-aware static checks run too - only when the reviewed revision is the working tree; adds tens of seconds (see [Static checks](#static-checks)) |
| `/codeReview [target] --no-static` | any of the above, but no static checks run: every checklist item is walked (see [Static checks](#static-checks)) |
| `/codeReview [target] --parallel=<n>` | any of the above, but `n` windows (1-8, default 6, and 8 for a run of 40 windows or more) are walked at once, over all the targets of the run |
| `/codeReview [target] --windows=all` | any of the above, but every target with files is walked by window walkers, a lone small one too, so the conversation that started the run only dispatches - what a pipeline agent that runs a review between its own steps uses (`references/nested-run.md`) |

A branch list is split on `,` and `;`. Git allows both characters inside a ref name, so a branch
literally called `feature/a,b` cannot be named in that list — it would be read as two branches and
reported as two "Branch not found" errors for names you never typed. Check that branch out and run
`/codeReview` with no arguments instead: auto mode reviews the current branch without naming it.

`--only-md`, `--with-checklist` and `--light` may sit anywhere in the arguments and are stripped before the rest is mapped to a mode.
The mapping is the context script's: the conversation hands it the argument line as it was typed (`review-context.cjs --args="<line>"`), so a flag left in the line is never read as a branch name.
The two formats are mutually exclusive: HTML mode leaves no `.md` behind, `--only-md` renders no HTML.
`--with-checklist` changes only what the finished report keeps: every file is walked, written and checked with its checklist either way, and without the flag the renderer cuts the checklists, the coverage markers and the cross-file `<!-- unverified:` block from it — from the page and from an `--only-md` Markdown alike.
The run's summary still states the coverage, read off the line the assembly prints.

`--project=<path>` moves the whole review to another repository: which tree is read and (in `staged`
mode) staged, where the reports land, and which `CLAUDE.md` and `.claude/doh/instructions/` bind.
Without it everything is relative to the current working directory. Pass it whenever the code you
want reviewed is not where your shell is — most importantly from a `git worktree`, which is how
implementNewFeature runs every task after the first; its review agent passes the task's own root on
both passes, so one task's review can never stage or report on another task's tree.

Branch names are sanitised for the filesystem, so two branches can land on one name — `feature/x` and `feature-x` both become `feature-x`. Reviewing both in one run would overwrite the first report with the second and make them share one `--since-last` snapshot; the context script warns and names both branches, and the fix is to review them in separate runs.

When the reviewed project has its own `.claude/` folder, everything the review writes lives in `<project>/.claude/doh/codeReview/`; otherwise the same layout sits in `reports/` inside this skill:

```
runs/<YYYY-MM-DD-HH-mm-ss>/<branch>/raport.html | raport.md
cache/<branch>/.last-review-<kind>.json
               .review-context-<kind>.json
               checklists/<kind>/<id>.md
```

Every run gets a folder stamped with its start time, holding one folder per reviewed branch; the report inside is always named `raport` (`.html`, or `.md` under `--only-md`), in every mode.
While a run works, its part files (`raport.partNN.md`), import ledger (`raport.imports.txt`) and work folder (`raport.work/`) sit next to the report and are removed once it is assembled.
The HTML page's `localStorage` key is `<stamp>/<branch>/raport.html`, so it never collides between runs or branches.
`cache/<branch>/` keeps what outlives a run: the `--since-last` snapshot, the context of the latest run, and the numbered checklists it read.
Branch names are sanitized for folder names (any character outside `A-Z a-z 0-9 . _ -` becomes `-`); the time uses `HH-mm-ss` because `:` is not allowed in Windows file names.
Only the 30 newest branch folders under `runs/` are kept — older ones are pruned at the start of a run, together with a stamp folder emptied by that. `cache/` is never pruned.
Reports written before this layout (`.claude/doh/{branch}/{branch}-…md|html`) stay where they are; a `--since-last` snapshot found there is moved into `cache/<branch>/` on the next run.

`--since-last` turns a run into a re-review: every run records the post-image blob of each reviewed file in `cache/<branch>/.last-review-<kind>.json`, and the next incremental run drops the files whose blob has not moved (they are listed in a warning, and the previous report stays the reference for them).
It is meant for a target already reviewed in this session — the implementNewFeature review step uses it for its second pass; on a first review it warns and reviews everything.
The snapshot is recorded while the context is built, before the first file is analyzed, so it says what the previous run intended to review rather than what it completed.
A review that never finished is known by its work folder, which only the assembly removes: the next `--since-last` then reviews every file that run was going to review, skips only the ones an earlier, finished review covers, and says so in a warning.
Until 0.39 it skipped them all, an unchanged tree reported "nothing to review", and the reader was asked to notice and run again in full.
Once the previous report has been pruned away, the run warns that nothing on disk covers the skipped files any more: re-run that target in full.

An interrupted review resumes by itself: a run that died before its assembly leaves its part files (`raport.partNN.md`) in its run folder, and the next run of the same target picks them up.
The context script lists every file whose part already carries a coverage marker in `target.resume.doneFiles`, points `reportPath` at the interrupted report, and the review analyzes only the rest before writing the cross-file pass anew.
A part the check had refused and the run never promoted comes back as its draft (`target.resume.drafts`): the resumed run promotes it instead of walking that file again.
It resumes only while the `.last-review-<kind>.json` snapshot proves the target still holds the content that run reviewed; otherwise it warns, names the run folder to delete and starts from scratch.
In folder mode, where no content is recorded, it resumes only for the same folder and warns that it did not check the content.
A resumed run keeps the file list it started with, so `--since-last` is ignored for it.
After a break longer than an hour (a usage limit, a closed laptop) run `/clear` and then the same command instead of typing "continue": the finished files come back from their parts, while "continue" would re-read the whole old conversation at cache-write price.
A compaction in the middle of a run needs nothing from you: the plugin's hook tells the compacted session where the run stands and what to read again (see [Mechanics](#mechanics)).

Each analyzed file ends its block with the checklist it was walked against — one ticked line per item — and a coverage marker, `<!-- coverage: <path> <checked>/<total> -->`, `<total>` being the number of checklist items the context script counted for that file; the finished report keeps both only under `--with-checklist`. See [Checklist coverage](#checklist-coverage).
Three groups of files are excluded from review and listed in one `Pominięto pliki wygenerowane/binarne:` line of the report:

- **generated** — lockfiles, `*.min.*`, source maps, `dist/`/`build/`/`out/`/`coverage/`/`node_modules/`/`.angular/`/`.idea/` output, plus code generated INTO the source tree where the convention says so: `__generated__/`, `*.generated.*`, `*.gen.ts`, `*.g.ts`, `*.pb.ts`, `*_pb.{ts,js}`. A folder merely named `generated/` is NOT skipped — the name alone does not prove nobody maintains it by hand;
- **binary** — images and `*.svg`, fonts, archives, PDFs, audio/video, executables, `*.wasm`;
- **prose** — `*.md`, `*.markdown`, `*.txt`, `*.rst`, `*.adoc`, and `CHANGELOG`/`LICENCE`/`LICENSE`/`NOTICE`/`AUTHORS`.

The third group is the one to know about: a documentation-only change is never reviewed, and the report still files it under the "wygenerowane/binarne" label, which describes the other two groups rather than this one. Nothing is lost — the instruction checklists are about code — but do not read an untouched `README.md` in the skipped list as a claim that the file is generated.

## Token cost

Small files are walked in batches.
Consecutive files of at most 60 lines and 60 checklist items each form one, up to 3 files, 150 lines, 120 items and 50,000 characters of Reads (bundles, contents and diffs) in all; any other file is a batch of its own.
The size cap matters because a small file's bundle is most of what its batch reads: on the 61-file test target, a const file of 2 lines comes with a 15 KB bundle.
One message reads a whole batch — every file's bundle, content and diff — and one message writes its parts, together with the Reads of the next batch, which the batch's last bundle names under `## Dalej`.
Inside a batch every file is still walked on its own, one after another, against its own checklist, and every part is checked as before.
The context lists the batches in `target.batches`, and a bundle's `partia:` line names the files of its batch.

A large target is walked in windows: runs of whole batches that one `doh:codereview-walker` sub-agent walks, `--parallel` of them at once over all the targets of the run (6 by default and 8 for a run of 40 windows or more, never more than the run has windows). In a review of stacked branches a window of a later part waits for the window of the earlier part that walked the same files: their verdicts on the items no changed line touches - an item whose rulebook `subject` (a template element, an ARIA attribute, a subscription) none of the lines the later part changed holds - carry over, lines moved to the new revision (`stack-carry.cjs`), and only the rest is walked again. Before each target's cross-file pass a light walker (`gaps.brief.md`, `check-part.cjs --gaps`) closes the items left `NIEZWERYFIKOWANE: poza recenzją` for a file the reviewed revision holds. A bundle, content or diff past what one Read returns is read in pages the brief lists. A walker's shell runs only the doh scripts and `sed -n '<N>p'` of a long line.
A file's walk adds about 14,000 tokens to a conversation — the thinking blocks of a response stay in it until the run ends — plus a third of the characters its Reads bring, and a conversation that grows past about 165,000 tokens is compacted: it loses every bundle it read, and every response re-reads all of it.
A window holds at most 130,000 tokens of walk, 10 files and about 50,000 tokens of estimated output (100 per checklist item, 60 per written line, 1,500 for a mechanical file) - the output is the walk's time, at about 100 tokens a second - the cuts falling so that the windows come out even (one more window rather than a one-file stub). The workflow's lanes start the costliest ready window first, of whichever target.
A target whose whole walk fits one window is walked in the invoking conversation, which then dispatches nothing but the cross-file pass - only when it is the run's only target: in a run of several, each gets at least one window, so the invoking conversation does not read the walk and grow while the workflow runs.
The light kinds (models, styles, translation files, tsconfig and ESLint configs) are walked by `sonnet` at effort `medium` when three or more of them come in a row.
A branch's exported tree carries a `.ignore` with `!*`: it lies under the project's ignored `.claude/`, and without it the Grep and Glob tools (ripgrep) found nothing in it.
The cross-file bundle lists only the repository facts that name a reviewed file, or none at all.
The windows are independent: each walker writes the parts of its own files, in order, and the part check asks a part only for the parts before it in its own window, and holds the one-response gap only between two parts of one window.
A kind can name the walker its files need: the models kinds (enums, interfaces, types, constants, model barrels) declare `"walker": { "model": "sonnet", "effort": "medium" }`, their files share windows only with their like, and such a window is spawned with that setting; every other window takes `--walker-model` / `--walker-effort`, or inherits. A project kind replacing a skill kind keeps its `walker` unless it states one.
A file whose whole diff the script finds mechanical (`scripts/mechanical.cjs`: a pure rename, import lines, formatting, or exactly the words the target's own renamed paths replaced, in any casing) carries `mechanical` (`rename`, `imports`, `format`, `substitution`), and its bundle opens with `## Zmiana mechaniczna (wykryta przez skrypt)`: what the diff did, the learned words, and where the old ones are still in the reviewed revision - the first answer to the gate's "did the change break something". The walker checks it against the diff and writes the `mechanical` marker, or walks the checklist when a line is behaviour. Such files share windows of their own - up to 25 files at 4,000 tokens of walk each - on `sonnet`, effort `medium`: measured on a 52-file rename branch (2026-10-27), 45 mechanical files took twelve windows on the session's model and 46% of the run's tokens for three Medium findings. The detection is conservative: a word is learned only from a renamed path, and a file counts only when every changed line is explained.
A mechanical file's bundle is short - the gate, the plan's addresses without their text, the way to write the `mechanical` marker - and its full bundle lies beside it (`fullBundlePath`, `NN-<name>.full.bundle.md`) for a walker that finds behaviour in the diff: the plan's text was 22 kB of the 28 kB such a walk read.
Since a window is a run of consecutive files, a target's files are numbered behaviour first, then the files of a light kind, then the mechanical ones - each group only when it has three files or more, so no file is left a window of its own - and a resumed run keeps the order its parts were numbered in. On the rename branch above that made seven windows instead of twelve.
Inside each group the files of one kind follow each other (a file no kind describes last), so a window meets fewer instructions and item dedup turns more of its item texts into references: on the five-target run of 2026-10-30, 17% less item text read by the window walkers than in path order.
Measured on a 115-file review (2026-10-27), before 0.26: 63 windows walked one after another took 94 minutes, and the invoking conversation paid 26.3M cache-read tokens just to send them, about as much as all the walkers together.
So a session with the Workflow tool hands the whole walk to it, in ONE run for every target with windows: the context's `workflow` is the call - `scriptPath`, `review-windows.js` copied byte for byte into the run folder, and `args`, the run's data. From 0.26 to 0.36 the copy carried the args written into a `const baked` line, so the conversation passed the path alone instead of retyping 3 kB of window tuples (42 windows, 2026-10-30); but Claude Code shows a workflow script for approval and cannot show a long one - on 2026-11-17 the copy came back as "script of 15,153 characters cannot be shown in full — approval is unavailable", four calls were refused in 25 minutes, and a 1,548-character script written by hand then walked the run in 8 minutes. So the script stays the same text on every run, under 6,000 characters (a test holds it under 8,000), with its explanations here rather than in its comments, and the run's data travels in the call: per target, its work folder `dir`, every window as `["<first>-<last>", "<model>", "<effort>", ["<target>:<window>", ...]?]` (the fourth entry the windows of an earlier stacked part whose verdicts it carries, which it waits for), `costs` (each window's estimated output, the queue's weight), `firsts` (the Reads of each window's first batch, sent in the message that reads its brief; a Read inside `dir` is named relative to it to keep the call short), `cross` (`{ model, effort, cost }`) and `gaps` (`{ model, effort }`, when the target has a gaps brief); at the top `lanes` and `next`, the assembly command handed back with the result. A refused call is not retried: SKILL.md sends the conversation to the Agent-tool path after one refusal. The workflow walks the windows of all targets from one pool of lanes, starts a stopped walker once more, sends each target's cross-file pass to a fresh `doh:codereview-cross` as soon as that target's windows are done, and the invoking conversation hears from it once, while it walks the small targets itself.
Measured on a four-branch review (2026-10-27): a workflow per target meant an approval each, and two runs side by side put seven agents at work at once - their `git grep`s, 1.6 s alone, took 30-250 s each. The script is copied because the Workflow tool runs a `scriptPath` only from a folder of the project, and the plugin's own was refused.
With more than one lane the first window walks alone for 20 s: its first request writes the prompt cache - the walker's system prompt and tools - that every other lane then reads.
A walker that stopped is started once more and skips the parts already on disk; one stopped by a rate limit halves the lanes first.
Without the Workflow tool the invoking conversation dispatches the windows with the Agent tool, `target.parallel` at once (the same lanes), and waits without ending its turn (`scripts/wait-part.cjs --path=<lastPart>`, repeated for every running window, returns when the first is on disk).
What to send next is the answer of `scripts/dispatch-plan.cjs --context=<contextPath>`, asked after every wait: the Agent calls of one message with their model and effort, the wait command for everything still running, the windows of a walker that stopped (the conversation's to walk), each target's open items and cross-file pass after its own windows, and at the end the assembly command.
The conversation reads no context file for the list of windows and counts no lanes; what was handed out is kept beside the context (`.dispatch.json`), so a call after a compaction hands nothing out twice.
An agent's end is a file too: the plugin's `SubagentStop` hook leaves every sub-agent's final message in the temp folder (`scripts/agent-done.cjs`), and `wait-part.cjs --agent=<agentId>` returns once it is there.
The walker is sent the path of its brief (`<workDir>/windowNN.md`) and nothing else: the brief names the target settings the steps name and every batch of the window with its parts and Reads.
The rules of the walk are in the walker's system prompt: `agents/codereview-walker.md` carries `references/walk.md` (Step 3, the report format of Step 4, the rationalizations), copied by `scripts/sync-walker.cjs` and checked by a test, so every walker starts from the same cached prompt instead of reading 70 kB of `SKILL.md` as its first tool call.
The last bundle of a window ends its `## Dalej` with an instruction to stop: the walker replies with one line, `WINDOW DONE <first>-<last>`.
A window that does not come back done — a refused dispatch, a refused Write, `WINDOW STOPPED` — is walked by the invoking conversation from its first missing part, and a session with no Agent tool walks every window itself, in order.
The context lists the windows in `target.windows`, as `{ files: [first, last], brief, lastPart, model, effort }`; the resume of an interrupted run builds them from the files still to walk, and a resume that carries drafts of refused parts has none.
Walkers side by side share a session id: item dedup (below) keys what was shown by the agent id a hook input carries, and is off for parallel windows whose hook inputs carry none.

The cross-file pass is a fresh agent's too, `doh:codereview-cross`: its system prompt (`agents/codereview-cross.md`, written by `scripts/sync-walker.cjs`) carries `references/cross-file.md`, the gates of the walk and the format of a finding - 31 kB against the walker's 70 kB plus the reference it read, which the pass re-read in each of its turns (48 turns of a five-target run, 2026-10-30). `target.crossBriefPath` (`<workDir>/cross-file.brief.md`) sends it to the cross bundle, and its part must carry a `<!-- questions:` block with a verdict for each of the five questions and each jscpd candidate (`pytanie#1-5`, `jscpd#<n>`): until 0.26 an empty cross-file part passed the check.
A target of four files or fewer that the invoking conversation walks itself (`crossInline`) makes the pass there too, with every file still in its context: a fresh agent re-read 0.4M tokens of its own for the pass over three files of one component, and found nothing.

The context script writes the report header itself, and the bundle's `## Zapis części` ends with the part's checklist skeleton — the plan's addresses in plan order, the pointed lines already in place, `…` for each verdict — while the part check writes in a prepared verdict (`gotowy werdykt`) or a coverage marker the walker left out.

Item dedup shortens every bundle read after the first: an item an earlier bundle of the run already showed arrives as a reference to that bundle, while the facts and probe hits under it stay this file's own; a rule line of `## Zapis części` an earlier bundle showed word for word arrives as `- zasada zapisu jak w paczce <bundle>` (that section was 9% of what the walkers read).

What a bundle no longer carries:
- the text of an item whose `subject` the file does not hold (see [Instructions](#instructions)): the bundle names it under its instruction (`zamknięte przez skrypt`), the skeleton leaves it out, and the part check writes its `OK (brak wystąpień - zamknięte przez skrypt)` line, or adds it to the instruction's `BRAMKA` line. Measured on the 188 files of 2026-10-30: 1,087 of 8,885 planned items, 703 of the 1,293 accessibility ones (no finding came from them), none of the run's 39 findings;
- the cases of every spec that imports the file: `## Spec` lists the file's own spec with its cases (or, without one, the one or two specs testing it) and every other spec by name - an enum imported by forty specs carried 22 kB of their test titles;
- the whole of a data file: a kind with `readChanged` (the base translation file) is read in the ranges its diff touched, with six lines around each (`- odczyt treści:`, and its Read in the brief and `## Dalej` with `offset`/`limit`), its facts and probes kept to those lines - a 3,000-line `en.json` was a window of its own, its bundle 95 kB of repository-wide duplicate phrases.

What it gained: a renamed file's bundle says how its rename pair and diff read (moved out of the walk's rules, which every walker read in every turn), and `## Usunięte deklaracje i ich użycia` lists the names the file's diff removed the declaration of with where the reviewed revision still uses them - the walkers searched them one Grep at a time.
A short diff rides at the end of its bundle, under `## Diff` (`diffInBundle` in the context; the bundle's `- diff:` line says so), and the brief, `## Dalej` and `target.start` no longer list the `.diff` file for a Read: 211 walkers in two weeks were 17% of all spend, each API call of a walker carries its ~30k-token system prompt, and a sample of 12 walkers made 41 Reads of bundles, 51 of contents and 25 of diffs (2026-11-30). Only a diff of at most 12,000 characters and 300 lines, with no line the bundle would cut, and only when the bundle with it still takes one Read (`pagesOf`, with room left for `## Dalej`) - a diff that would add a page stays a Read of its own, so no file costs more Reads than before. The `.diff` file is still written: the part check, the cross-file pass and a conversation that walks a failed window read it. The content stays a file of its own: the line numbers its Read prints are the ones every finding cites.
In the same change `references/walk.md` (and so the walker's system prompt) lost about 10% - the dated evidence its rules came from, now here: one walker of 2026-11-05 made 80 Reads, most of them whole neighbouring files, for a 10-file diff (hence the 60-line Reads around a hit); 4 findings of a five-part review were rejected on 2026-11-16 because later parts used what part-1's review called unused (hence `symbol-uses.cjs --refs=<stackTip.revision>`); 6 of 21 self-review findings of 2026-11-16 asked to take back what the user had picked (hence `decisionsPath`); a window of 52 messages spent most of them on one search each (2026-11-05), and in a 250-file run 62% of the lookup messages held one call, 56% of all tokens read (2026-11-12) (hence one round of lookups per file); 9 of 26 refused walker writes of 2026-11-16 were an Edit of a draft never read; of the 58 problems the check named in a 245-file run, 33 were an OK note naming another item (2026-11-16). The rationalization table now points at the rules instead of restating them, and Step 4's PR-field text is condensed; no rule, verdict form or FIXED IDENTIFIER was dropped.
A compaction resets it, so the bundles read after one show every item in full again.
It is on by default since the A/B run of 2026-10-01 (`scripts/score-review.cjs --compare`), and always on.

A compaction re-attaches only the head of `SKILL.md`, so that file is ordered by need rather than by step, and since 0.26 it holds the orchestration only (21 kB instead of 86 kB): it fits in the re-attached head whole.
The walk is `references/walk.md`, read only by a conversation that walks a file itself; Steps 1–2, which run once, stand after a `<!-- one-time:start -->` marker; the cross-file pass and the assembly are `references/cross-file.md` and `references/assembly.md`, read when the run reaches them.
After a compaction the plugin's hook names where the run stands and what to read again (see [Mechanics](#mechanics)).

Turns are what a run pays for: every message of a reviewer reads its whole context again, so a turn at 110k tokens costs more than the part it fixes.
Two runs on 0.37 (2026-11-30: five stacked parts, 325 files, 127 agents, 112M tokens of cache read; 2026-12-02: four targets, 47 agents, 36M) were measured turn by turn, and since 0.38:
- A refused part costs three more turns (the draft read, edited, moved), and 19% of the part Writes of the larger run were refused (63 of 327, in 64 of 128 agents).
  The most frequent problem (49 times in the two runs) was a `NARUSZENIE` no finding named in its `**Reguła:**`: when exactly one finding of the part stands on the lines the verdict cites, the hook adds the address to that finding itself (`bindViolations`); lines of two findings, or of none, stay with the check.
  The next (42 times) was one `OK` with lines written across a line of several items: the skeleton marks such a line `[zakres: tylko brak wystąpień albo BRAMKA, inaczej osobne linie]` (the hook drops a note copied into a part, the stack carry one left on a line narrowed to a single item).
  A refusal explains a rule once: a later problem under the same rule ends in `jak wyżej`, and the draft's Edits are asked for in one message.
- 354 of 1288 turns held nothing but searches, most of them a single Grep; the cross-file pass of the largest target (111 files) made 44 such turns between 100k and 330k tokens of context and alone read 10.3M.
  The third message in a row that is one Grep or Glob - and every second one after it - gets a one-line note to send the remaining lookups together (`review-hooks.cjs countLookup`, a counter per agent beside the session's state; a Read in between starts it again).
- 30 Bash calls were refused, among them calls the rules ask for: `symbol-uses.cjs` of the fixPr skill (the stack-tip check of `references/walk.md`; one item ended `NIEZWERYFIKOWANE` with the refusal as its reason) and a doh script's output cut by `| tail`.
  Both run now; a `head` or `tail` passes only after a pipe and with no file of its own.
  A refused `sed -n '<A>,<B>p'` names the Read that prints the same lines (`offset`, `limit`).
- Three of four gap agents read the outside file and changed nothing, so four files stood in the coverage line as not walked over items only the running application answers: an item the outside file does not settle now gets the reason that is true (`działająca aplikacja:` or `narzędzie:`), which the coverage line counts apart.

What the same measurement ruled out: no agent read the same range of a file twice (58 of 1479 Reads overlapped an earlier one, 0.7% of the characters read), and the files the coverage line calls `z samymi gotowymi NIEZWERYFIKOWANE` are ordinary walked files (55-61 items each) with two lines the hook writes - nothing a window could skip.
A walker's first turn is about 37k tokens before it reads a file: roughly half is its system prompt (`agents/codereview-walker.md`, 68 kB), the rest the harness, the session's instruction files and its MCP servers (below).

Every MCP server of a session costs tokens on every request — its tool names and its instructions — while the review calls no MCP tool but headroom's `headroom_retrieve`, for a tool output the headroom proxy compressed.
A session that loads only that server is leaner:

    claude --strict-mcp-config --mcp-config review-mcp.json

with `review-mcp.json`:

    { "mcpServers": { "headroom": { "type": "stdio", "command": "headroom", "args": ["mcp", "serve"] } } }

`--strict-mcp-config` ignores every other MCP configuration, the claude.ai connectors included; the skill, its hooks and the plugins load as usual.
Without the headroom proxy, `{ "mcpServers": {} }` in that file starts the session with no MCP server at all.

## Instructions

The review rulebook is `instructions/`: one JSON file per **file kind** — a feature component, its template, an NgRx reducer, the spec of each, a config file, … — with `other` for every path no other kind identifies.
A kind says where its files live and carries the whole checklist such a file is walked against:

    {
      "kind": "ngrx-reducer",
      "pattern": "src/app/<area>/data-access/+state/<name>.reducer.ts",
      "role": "Reducer of a feature slice.",
      "itemCount": 65,
      "instructions": [
        {
          "id": "ngrx-reducer",
          "name": "NgRx Reducer",
          "selectedItems": "1-18",
          "checklistSize": 18,
          "items": [
            { "id": "ngrx-reducer#1", "text": "File lives in `<area>/data-access/+state/<area>.reducer.ts`; …" },
            …
          ]
        },
        …
      ]
    }

- `kind` names it, and `role` says in one line what such a file is; optional `notes` tell the reviewer what the checklist alone does not (why an unusual instruction is in the plan, what a finding there means).
- `pattern` is where the files live — one pattern or a list of them, see [Patterns](#patterns).
- `instructions` is the plan, in the order it is walked: one entry per instruction, holding the items this kind walks, every item under its address `<id>#<n>` and with its text.
  `selectedItems` (those numbers), `checklistSize` (how many items the instruction has in all) and the kind's `itemCount` are checks: a count that disagrees with the items listed is reported as a warning.

An item may carry twelve more keys, each checked when the rulebook loads, so a typo warns instead of silently binding nothing:

- `facts` — the repository fact kinds (`scripts/repo-facts.cjs`) that contradict an OK on this item, e.g. `["export-unused", "barrel-unused"]`.
  A fact of such a kind found in a reviewed file is printed under the item in that file's bundle as a `FAKT` line, and the part check refuses a clean verdict that does not answer it.
- `probe` — one probe or a list: code that often breaks the item (`{ "pattern": "<regex>", "message": "…" }`), code that should be there and is not (`{ "absent": "<regex>", "anchor": "<regex>", "message": "…" }`), a built-in scan (`{ "builtin": "for-without-empty" }`) or a fact kind that points rather than contradicts (`{ "fact": "export-single-importer" }`).
  A hit is a `SONDA` line of the bundle: it never makes a finding by itself, it names a line the item's verdict must answer.
- `secondQuestion` — one question an OK on the item must also answer (`drugie pytanie: <answer>`).
  It is kept for the items the scorer's false-OK list (`scripts/score-review.cjs`) shows ticked OK where the answer key has them broken and the entry went unreported, and which no `facts` or `probe` of the item would have contradicted.
- `answer` — the script's answer to that question, computed from the whole repository: `repo-search` (every literal, condition with a value and label mapping of the file, and every `key: value` pair of a script, with how many other files hold it; of a spec its literals and pairs against the other specs and the code, test titles left out), `input-binding` (where `withComponentInputBinding()` is on, and where route parameters are read by hand) or `area-layout` (the folder of the file in its area's canonical layout, the area's folders with their file counts, what lies outside the layout, barrels beyond `models/`, interceptors and the routing files).
  The bundle prints it under the question as `odpowiedź skryptu:`, so the review cites it instead of running that search again; a file the literal passes do not read (a stylesheet) gets no `repo-search` answer, and facts read from part of the repository give none at all.
- `severity` — the severity every finding naming the item is reported with (`critical`, `high`, `medium`, `low` or `missing-unit-test`), in place of its instruction's (see below); the bundle prints it under the item as `ważność stała:`.
- `sameAs` — the items one defect breaks together with this one, each naming this one back.
  A bundle whose plan holds both prints `ta sama wada:` under the item, and such a defect is ONE finding naming both addresses.
  The part check notes two findings of one part over identical lines - under such a pair, or under two instructions no pair links - so that one defect seen by two rules is merged rather than reported twice; two items of one instruction stay two requirements.
  Test data a spec repeats in its own cases is `unit-tests#12`'s (Medium), not `code-quality#1`'s (High): the script's answer for a spec says so when it lists such a repeat - in a measured run both High findings were fixture literals, each a second report of a `unit-tests#12` finding on the same lines.
- `unverified` — the prepared `NIEZWERYFIKOWANE` reason of an item no review can settle from the files (the order the tests run in, a green spec run), opening with `narzędzie:`, `poza recenzją:` or `działająca aplikacja:`.
  The bundle prints the whole verdict line under the item as `gotowy werdykt:`, and the part copies it unless it reports a `NARUSZENIE`.
- `subject` — one regular expression or a list (case-insensitive) finding the constructs the item is about: a file none of them matches has nothing the item can bite on, and the script closes the item (`OK (brak wystąpień)`) instead of handing it to the walker. Only for an item whose subject's absence IS compliance - a prohibition, or a requirement about a construct (`<img>` has `alt`) - and broad on purpose: a pattern that misses costs a walked item, one that wrongly closes costs a finding. An item with a prepared verdict, a second question, or a fact or probe line in the file is never closed, and a walker that sees the subject anyway writes its own line, which wins.
- `handoff` — items this one gives part of its subject to, which its OK may name beside its own lines: `code-quality#1` hands test data a spec repeats to `unit-tests#12` (7 refused parts of 32 on 2026-10-30 were that OK citing its partner), `performance#1` the `async` pipe to `component-template#8` and `feature-component#4`. The bundle prints `przekazuje:` under the item; any other address in an OK stays a deferral the check refuses.
- `companion` — items of a template's class file whose finding, about the same names, is this template item's defect seen from the class: the assembly folds the template's finding into the class's (`component-template#8` with `feature-component#4` and `best-practices#12`: an `async` pipe on the stream the class re-exports).
- `okEvidence` — what an OK of the item cites (`pierwsza linia każdej funkcji`), printed under it as `dowód OK:`, for the items whose OK most often cited the whole file and was refused.
- `severityInSpec` — the fixed severity of the item's findings in a spec file, over `severity`: `code-quality#1` and `#2` (duplication, High) are Medium there - 4 of the 6 High findings of a five-target run were copied tests.

A thirteenth key, `static`, is not written in the kind files: `rulebook.cjs` puts it on every item `static/static-map.json` names, in every kind (see [Static checks](#static-checks)). Each entry is a linter rule or a script check with a level: `decides` makes the tool's answer the item's verdict, `points` only names a line the verdict must answer, and an item marked `partial` has more in its text than its entries check, so the script never closes it.

A kind may set `"readChanged": true`: its files are data whose walk reads only the lines the diff changed, with a margin (see [Token cost](#token-cost)); `i18n-source` and `i18n-locale` do. A locale file is the translation team's, so any line its diff touches is the finding (i18n#1) - reading all 180 kB of `es.json` for seven renamed keys put each locale file in a window of its own (2026-11-03). A `.snap` file is the `jest-snapshot` kind: two items on `sonnet`/`low` - where it lies, and whether it changed together with its spec or the code beside it (a `snapshot-without-change` hint) - instead of a full walk against the universal points.

An instruction appears in every kind that walks any of it, and its items keep their numbers everywhere: `security#7` (no secrets in the diff) is the same rule in `ngrx-reducer`, which walks `security:7-8,13`, and in `other`, which walks `#7` alone.
So narrowing a checklist changes which numbers a kind lists, never what a number means.
Two kinds of one layer that disagree about an item's text or its other keys, or about an instruction's `name`, `gate`, `findings`, `preamble`, `checklistSize` or `severity`, are an edit that reached one copy only: it is reported, and the file first in path order wins.

`preamble` holds the paragraphs the reviewer reads before an instruction's items — what the instruction owns and what it leaves to another one.

An instruction may declare a one-line `gate` — a precondition the reviewer answers from the file's CONTENT before walking the items, for what a pattern cannot see (a `.ts` file holding no markup, a barrel carrying no behaviour).
A failed gate collapses the whole instruction into one ticked range line naming what is absent; an unclear answer means the gate holds and the items are walked.
Gates reach the reviewer as the top-level `checklistGates` map.

An instruction may also declare `findings: "per-file"` when its items are facets of one requirement rather than separate ones.
`test-coverage` does: a file without a spec leaves its branches, failure paths and edge cases untested at once, and that is one defect to fix.
A file's breaches of such an instruction are one finding naming every item broken, and the part check refuses a second one.
A test-coverage finding asks only for the tests the fixed code still needs: never for logic another finding moves out of the file or deletes as a duplicate, never for a spec an item forbids (`http-service#14`).
Code another finding calls consumer-less keeps every other finding, missing tests included.
Without the key every item is its own requirement, so the part check refuses a finding naming two items of one instruction.
The ids reach the reviewer as the top-level `checklistPerFile` list; any other value warns and is ignored.

An instruction may fix the severity of its findings the same way, with `severity` on the instruction; an item's own `severity` wins over it.
The bundle prints it under the instruction's heading as `Ważność stała:`.
A finding naming several addresses takes the highest severity they fix — or the reviewer's own, when one of its addresses fixes none and the reviewer's is higher.
The assembly sets that severity on every finding, whatever the part said, and prints how many it changed.
A finding the reviewer marked 🔵 Missing Unit Test keeps it, since a missing spec is 🔵 whichever item flags it.

Performance, security, architecture, accessibility (WCAG 2.2 level AA — always 🟡 Medium), code quality (duplication from its third copy, dead/unnecessary/boilerplate code, inconsistency — always 🟡 Medium) and test coverage have instructions of their own, walked by every kind they concern.
State follows one approach: a view's state - a page, the steps of one wizard, a dialog - lives in an `@ngrx/signals` `signalStore()` (the `signal-store` instruction, walked by the `component-signal-store` kind, and `signal-store-unit-test` by its spec, `signal-store-spec`), and an NgRx slice exists only for data several independent views share (`architecture#13`).
Renames have an item of their own, `general#14`: a rename leaves no use of the old name anywhere - the base-language `en.json` included, while the other locale files stay the translation team's and keep the old key (i18n#1) - and whoever renames has a fresh sub-agent search the tree for leftovers (fixPr's fix agent does it in its Step 3); the review reports each leftover it finds.
The reviewed project's own `CLAUDE.md` (repo root, if present) is one more rulebook: its rules decide verdicts and override conflicting checklist items, but get no `<id>#<n>` of their own.
Every file is also reviewed against the universal points (cross-file consistency incl. architecture and naming, regressions, readability), whatever its kind.
A regression there is behavior the change breaks — a crash, a wrong result, a flow the user cannot finish.
A performance, security, architecture or test-coverage concern counts only through its own checklist, never as a universal point, so what none of its items names is not reported.

A reviewed project can also carry its own kinds in `<project>/.claude/doh/instructions/` (every `.json` under it), layered on top of the skill's:

- a project kind of the same `kind` name REPLACES the skill's kind — its pattern and its plan with it;
- any other project kind is one more kind;
- an instruction a project kind lists overrides, in every kind, only what it restates: its `name`, `gate`, `findings`, `preamble`, `checklistSize` or `severity`, and the texts of the items it lists.
  Everything else keeps the skill's text.

Markdown files in that folder are the rulebook format from before kinds existed: they are ignored, and named in a warning.
The folder is reported as `projectInstructionsDir` in the context JSON, the implementNewFeature coding rulebook layers it the same way, and the `.claude/doh/.gitignore` written for run artifacts explicitly un-ignores it so the rulebook can be committed and shared.

A project rule that applies across kinds is a Markdown file in `.claude/doh/local/`, not a copy of every kind: each `*.md` there is one instruction, walked by every kind where its front matter lets it.
A project that keeps its rule files in another folder, for other tools too, names it in `.claude/doh/codeReview.json` - `{ "localRules": ["docs/review-rules"] }`, each folder relative to the project - instead of copying them there: every rule file of such a folder is loaded the same way, a file with no front matter or no checklist is passed over, and a folder outside the project or one that does not exist is skipped with a warning.
A rule file:

```
---
name: UI naming, wording and i18n labels
id: naming-convention          # optional, else the file name
aliases: [naming-covention]    # ids it was known by: a kind or report naming one reads as this
applies-to:                    # path patterns, the kinds' own grammar, matched against the whole path
  - "**/*.component.html"
  - "**/models/**/*.ts"
applies-when: user-text        # optional: what the reviewed lines must hold
severity: low                  # optional: the fixed severity of its findings (--light leaves low items out)
item-severity:                 # optional: an item's own fixed severity, `<n>: <level>`
  - 14: medium
same-as:                       # optional: one defect seen by another instruction too, `<n>: <address>[, …]`
  - 60: i18n#11, general#7
---
## Checklist
- an item, numbered `<id>#1`, `#2`, … in order
```

Two more front-matter lists give items a `subject`, so the script closes what a file has nothing of: `item-subject` (`- 14: <regex>`) for one item, `section-subject` (`- Chart labels: chart`) for every item under that `##`/`###` heading - an item's own wins. A modified file also closes an item whose subject only its untouched lines hold, with the evidence `brak wystąpień w zmienionych liniach - zamknięte przez skrypt`.

`severity`, `item-severity` and `same-as` are what a kind file's instruction says in `severity` and in an item's `severity` and `sameAs`; the skill's item a `same-as` names is given the link back in the run's rulebook, since a local rule cannot edit the skill's kinds. Before, a local rule had no severity at all: `--light` walked all 87 items of a wording rule whose own text calls most of them Low, and one hard-coded option label came back as two Medium findings on the same lines.

The checklist is every bullet under a `##` section whose heading says checklist or conventions (prefixed with its `###` subsection), and everything else of those sections is the preamble.
`applies-when` takes `user-text` — the lines hold text a user reads or the key carrying it: a translation file, a template with text, a translation-key-shaped literal, a translate call, a label-like property with a literal — or a regular expression; it reads the lines the review reports on (all of an added file).
A kind instruction can carry the same scope as `appliesTo` and `appliesWhen`.
Measured on a monorepo (2026-10-27): a UI-wording rule appended to every kind by a project script made 71% of all verdicts of a 115-file review and no finding, and its 87 items pushed every plan past the batch limit; scoped, a reducer walks 43 items instead of 130.
A project kind that replaces a skill kind and names a fact kind this version lacks is reported as a likely copy of an older version's kind.

### Matching

A reviewed file walks the checklist of the ONE kind that describes its path most specifically, compared in this order:

1. the literal characters of the pattern's file-name segment — `<name>.component.html` beats `*.html` wherever both match;
2. a match of the whole path beats a match of the file name alone;
3. the literal characters of the pattern's folders.

A kind still matches by file name alone when the file sits somewhere its pattern does not expect: a `user.actions.ts` outside `+state/` is still NgRx actions, reviewed as such, and its misplacement is one of the kind's own items.
`"exactLocation": true` turns that off — the kind then covers only the paths its pattern spells out, which is how `component-folder-directive` takes a directive only while it sits in a components folder.
Two kinds describing a path equally well are a rulebook defect: the context warns, and the file is reviewed as the project's kind before the skill's, then as the one first by name.
A path no kind describes is warned about and reviewed only against `CLAUDE.md` and the universal points; with the shipped `other` kind that happens only when a project replaces `other` with a narrower pattern.

### Patterns

A pattern is a `/`-separated path, matched case-sensitively against the END of the path relative to the repo root, so `src/app/<area>/…` also covers the same tree inside a workspace (`apps/web/src/app/<area>/…`).

- `<name>` (any word in angle brackets) is one or more characters of one path segment; the word only documents what the segment holds.
- `*` is any run of characters within one segment, none included; `**` is a whole segment standing for any number of folders.
- `(a|b)` spells alternatives: `<name>.component.(scss|css)` is two patterns, and groups may nest.
- A list of patterns is one kind covering each of them; the best-matching one scores the path.
- Everything else is literal.

Braces (`{ts,html}`) and a leading `!` are errors: the kind is skipped with a warning naming the pattern.
Write `(ts|html)` instead, and let a more specific kind take the files you meant to exclude.

## Checklist coverage

The context script hands every file a `plan` index into `checklistPlans` — files of one kind share one entry, so the plans grow with the kinds in the diff, not with its files.
A plan names its `kind` and `role` (and `notes`, when the kind has any), and its `checklist` lists one `<id>:<items>` entry per instruction of that kind, in walking order, where `<items>` names WHICH items the file walks — `general:1-13` for a full checklist, `accessibility:6-17,19-21,23-24,27-29` for one the kind narrowed.
`checklistTotal` stays on the FILE and is their sum.
`instructionsCatalog` lists every instruction the run's plans walk, once: its `id`, `name`, `items` (the numbers any plan walks) and `numberedPath`, a copy of just those items kept for a lookup — so a diff of stylesheets never loads the TypeScript rulebook.
The reviewer reads only the instructions' preambles up front (`rulebookNotesPath`), and each item's text in the bundle of the file it is walked on (see [Mechanics](#mechanics)).
Item `<id>#<n>` keeps its number in every kind — the address the reviewer ticks it off under, whether or not the file walks every neighbour.

The reviewer walks that list item by item and writes the result next to the file's findings, as one HTML comment block per file:

    <!-- checklist: src/app/user.component.ts
    [x] accessibility#3,#10-11,#15-16 — BRAMKA: plik nie buduje DOM ani nie zarządza fokusem
    [x] general#1-5,#7-13 — OK (brak wystąpień)
    [x] general#6 importy między obszarami — NARUSZENIE (12, 18)
    [x] component#1 OnPush — NARUSZENIE (4)
    [x] component#2-14,#16-27 — OK (brak wystąpień)
    [ ] component#15 walidatory runtime — NIEZWERYFIKOWANE: poza recenzją: src/app/shared/base-form.component.ts
    -->
    <!-- coverage: src/app/user.component.ts 96/97 -->

Items of one instruction that share a verdict are collapsed into ONE line addressed by a range or list of ranges (`general#1-5,#7-13`); expanded, the block still holds exactly `<total>` items, each exactly once. `NARUSZENIE` and `NIEZWERYFIKOWANE` keep their own line and their own short label, while a collapsed OK or BRAMKA range needs none — the address is the reference.
`[x]` is set only for an item checked 100%: `OK (<lines or "brak wystąpień">)` when the file complies, `NARUSZENIE (<lines>)` when the item produced the finding above it, `BRAMKA: <what is absent>` when the instruction’s gate failed for this file.
Anything the reviewer could not verify stays `[ ]` with the reason — an honest gap, not a rounding error.
The reason names what was missing, after one of three prefixes: `narzędzie:` (a tool the run did not run), `poza recenzją: <path>` (a file outside the review — it must exist, and must not be reviewed itself) or `działająca aplikacja:` (data only the running app has).
The project lacking what an item requires is a `NARUSZENIE`, never a reason.
An item under which the file's bundle printed a fact, a probe hit or a second question gets a line of its own whose verdict answers them: an OK against a `FAKT` carries `fakt nie dotyczy: <why>`, every line a `FAKT`, `WSKAZÓWKA` or `SONDA` points at is cited, and an OK on an item with a second question carries `drugie pytanie: <answer>`.
An item left `[ ]` in 3 or more files is answered once more, for the whole target, in the cross-file part's `<!-- unverified:` block.
A file whose whole diff is mechanical writes `<!-- coverage: <path> mechanical -->` and no block: its walk was the gate's two questions, not the checklist.

The renderer expands every range and recounts the ticks instead of trusting the marker: a missing block, a block shorter than `<total>`, a marker the ticks do not back up, an item ticked twice by overlapping ranges, a malformed range, an id that matches no instruction file (a mistyped `a11y#1-30` would otherwise count toward coverage as if `accessibility` had been walked) and an unticked item all become warnings, and the ticked lines become the page's **Pokrycie checklist** section.
All of that happens under `--with-checklist`; without it the renderer cuts the blocks and markers before it parses, and the coverage is checked by `check-part.cjs` alone, which prints it once the parts pass (`check-part: pliki z pełnym przejściem checklisty: <full>/<files>`, then every file with an open item and its `<checked>/<total>`).

Any warning keeps the Markdown next to the HTML, but the two kinds mean opposite things.
A `nierozpoznana`/`nieczytelny` warning is a line the parser could not read: the report drifted from the format and the HTML lost that finding or that tick — worth fixing.
A `sprawdzono <checked>/<total>` warning is the parser succeeding: the block was read perfectly and simply carries an item left `[ ]` with its reason.
That is the honest gap above, working as designed — never close it by ticking an item nobody checked.
Only a `--with-checklist` run raises it, because otherwise the renderer cuts the blocks unread; the assembly's coverage line names the same gap either way.
(Two more warnings go to stderr only and never keep the Markdown, because neither says anything about the format: a `--with-checklist` report with no coverage markers at all, and a failure to detect the pull request.)

## Light runs

`--light` reviews against a shorter rulebook: every plan leaves out the items whose fixed severity is `low` — the item's own `severity`, else its instruction's (see [Instructions](#instructions)) — and an instruction left with no item drops out of the plan.
An item carries `low` when it rules on form rather than behavior — naming, formatting, imports, file and folder layout, the choice between two equivalent patterns, typing, spec and workflow conventions, consistency with the surrounding code (`code-quality#8`): component and model file names, i18n key names, `describe`/`it` titles, the order of actions, handlers, selectors and facade signals, `[class.x]` over `ngClass`, `host: {}` over `@HostBinding`, self-closing tags.
Such an item is fixed `medium` instead when its findings are worth reporting in every run — descriptive names are `general#2`, `data-test` hooks `component#23`, `component#24` and `component-template#13`.
An item that pairs a clause of form with one that can break the build or the behavior carries `low` too unless it was singled out the same way, and a fixed severity sets the severity of the item's findings in every run, not only under `--light`, so a finding naming only such items is ⚪ **Low** whatever it breaks.
Everything built from the plans follows: `checklistTotal`, `instructionsCatalog` and the bundles hold only what is left, so a file walks and ticks the shorter list as its whole checklist.
The context script warns how many items it left out and names the first ten; when no item of the rulebook has severity `low`, it warns that every checklist is walked whole.
A finding of an item without a fixed severity still gets the severity the reviewer judges, so a ⚪ **Low** finding can still reach a part.
The renderer cuts every one of them, after the assembly has set the fixed severities, together with a file section the cut leaves without a finding: the `severity:` line prints `low=0`, and a report left with no finding at all says `Nie wykryto problemów.`.
The page also carries no code — no snippet under a finding and no full view of a file.
Under `--with-checklist` the walked items keep their verdicts, so an item whose only finding was Low still reads `NARUSZENIE` (✗ on the page) with no finding left to show for it.

The setting is recorded with the run.
While `--light` leaves out any item, an interrupted run is resumed only by a run of the same setting, because the two walk different checklists; otherwise the context script warns, names the run folder to delete and starts from scratch.
A `--since-last` run without `--light` after one with it warns that the files it skips were never checked against the items of severity `low` and that the previous report shows no Low finding — re-run that target without `--since-last` for a full review.

## Review scope

Everything is evaluated, but only what the change touched is reported:

- A finding must be carried by a line of the file's `changedLines` — pre-existing violations on untouched lines are never reported, at any severity.
- Added files (and every file in folder mode) have no diff, so their whole content is in scope.
- Four carve-outs, each stating its link to the diff in `**Problem:**`: a file with no diff at all (`changedLines: null` — an added file, or any file in folder mode), an obligation the changed lines create (missing spec case, missing teardown, missing required attribute), a regression the diff causes in untouched code, and the consequences of a deletion-only diff.
- REST endpoint paths and their `endpoints` keys are out of scope — their wording, casing, versioning, segments, slashes and changes are never reported. The one exception is an absolute URL inside the value (protocol + domain, `localhost`, IP with a port), reported as a hard-coded base URL.
- A line whose only change is mechanical — an import, a renamed identifier, a renamed file, folder or selector, pure formatting — counts as untouched, so a violation that was already sitting there stays unreported. A file whose whole diff is mechanical gets no logic pass at all; it is reviewed for two things only: what the change **broke** (a template, spec, barrel, route, style, translation or import still using the old name or path) and how the change itself **breaks an instruction** (a name against the naming rules, a renamed component whose selector, folder, file name and `.html`/`.scss`/`.spec.ts` siblings did not follow, a moved file in the wrong layer). The rename pair is on the file entry as `oldPath → path`, because a path-limited diff renders every rename as a brand-new file.

## Base branch detection

Only branch targets have a base: `staged` reviews the uncommitted changes themselves (the index against `HEAD`) and `folder` reviews the working tree, so neither compares branches.

For a branch, the base is the first of these that answers:

1. **The target branch of its open pull request** — asked straight of the GitHub REST API, so the review diffs exactly what GitHub shows. Resolved to `origin/<base>` when that ref exists, rather than to a possibly stale local branch of the same name. A PR base that was never fetched is reported as a warning and the detection falls through to step 2.
2. **The branch it was created from** — among the 60 most recently updated local and `origin/` branches, the one the reviewed branch is fewest commits ahead of. Ties go to the conventional names of step 3, in their order, then to a local ref over its `origin/` twin. A feature branch that already contains the whole reviewed branch is skipped, so a branch created *from* the reviewed one never becomes its base; the same from a conventional name is kept, because there it means the branch has not diverged from the trunk yet (or is already merged into it) and an empty diff is the honest answer. This step is skipped entirely when the reviewed branch *is* one of the conventional names — `master` was not forked from anything, and every feature branch merged into it would otherwise look like a very near fork point.
3. **The conventional candidates** — the branch pointed to by `origin/HEAD`, then `main`, `master`, `develop`, `dev`, nearest merge-base first. This is also the answer for a branch already merged everywhere: its diff is empty, which is the truth about it.

No usable candidate → the run stops with a clear error.
The terminal summary names the base and which of the three steps picked it.

## Duplication scan

Every target is scanned for copy-paste by [jscpd](https://github.com/kucherenko/jscpd) before the review starts, and every duplication finding — whether jscpd listed it or the review found it — is reported as 🔴 **High**.

- **What is scanned** — the whole reviewed revision, not only the changed files, because a copy of an untouched file is found only when that file is scanned too: the branch's commit, the index for `staged`, the working tree for `folder` (tracked and untracked files, not the ignored ones). The revision is exported to a temporary folder outside the repository and deleted afterwards; the checkout, the index and every ref stay as they were. Paths the review skips and `.snap` files are left out.
  In a repository of several projects (a folder with `package.json`, `project.json`, `ng-package.json`, `tsconfig.app.json` or `tsconfig.lib.json`, or a `root` of `angular.json`/`workspace.json`), only the projects holding the reviewed files and the ones their imports reach are scanned (`scripts/review-scope.cjs`), and the repository facts read the same part: on the monorepo above, 4 796 fact files instead of a 5 000-file cap that made every fact a mere hint. A reviewed file another project imports through a tsconfig alias from outside that part keeps hint-only facts; a reviewed script outside every project means the whole repository, as before. The context's warnings name the projects read.
- **What is kept** — only the clone pairs the diff wrote: one side has to be at least half made of changed lines, and the block has to exist at least three times, because a duplication is a finding from its third copy.
  The copies of a block are what it was paired with and what those were paired with — two steps, the pairs the diff did not touch included, never the whole chain of overlapping blocks behind them: on an Angular monorepo that chain put a median of 9 337 "copies" behind each of 50 candidates, 59 MB of context and bundles no Read could open.
  A block with more than 12 copies is boilerplate (a TestBed setup, a store skeleton) and is not a candidate — the context's warnings count them — and a candidate names at most 3 of its copies, with `copies` giving the total.
  The written side is the copy the finding is anchored on, every other copy of its group a source it repeats.
  Editing one line inside a clone that already existed is therefore not a candidate.
  jscpd's own `--baseline-from-ref` was measured and rejected for exactly that case: a one-literal edit changes the clone's fingerprint and reads as two new clones.
- **How it matches** — token runs of at least 30 tokens (`--min-tokens 30`), with renamed identifiers (`--ignore-identifiers`) and one or two inserted or dropped lines (`--max-gap-lines 2`) still matching. jscpd's default of 50 tokens was measured on 15 commits of an Angular monorepo: it listed 24 candidates against 67 at 30, and missed e.g. a nine-line mapping copied within one component. Import statements are skipped, because with identifiers ignored any two import lists match. The AST mode (`--similarity`) is off: on the same monorepo 212 of its 235 pairs were the CLI-generated spec skeleton matched against every other spec. The project's own `.jscpd.json` and `package.json#jscpd` are ignored, so its threshold and ignores never decide what the review sees.
- **What the review gets** — `target.duplicationCandidates`, at most 50 per target (the overflow is a warning): `{ path, lines, sources: ["<path>:<from>-<to>"], kinds: ["exact" | "renamed" | "similar"] }`. The reviewer opens every copy of each one and dismisses it only when the blocks share no logic: a shape the framework or a generator dictates (a TestBed skeleton, a module or route declaration, a generated `project.json` or `tsconfig`), parallel data (translation files), or the same syntax around different calls and fields.
- **What jscpd cannot see** — logic written again in other words, or a helper that already exists in a shared folder. For every exported function, class, pipe, directive, validator, util or constant the diff adds, the review therefore searches the reviewed revision itself with the Grep tool over `target.snapshotDir` (or, without one, with `target.commands.grep`: `git grep` over the branch's commit, the index, or the working tree, its matches written to a file of the target's work folder).
- **Running it** — `npx --yes jscpd@5.3.1`, pinned because the report shape is read as that version writes it. Nothing is installed into the project; the first run downloads jscpd into the npx cache, later runs are served from it. A scan that cannot run — no npx, offline on the first run, a timeout after 180 s — never stops the review: it becomes a warning, and duplication is then searched for by the review alone.

Step 1 runs only when a remote points at github.com, and needs no tooling at all — see [GitHub access](#github-access). A call that cannot be made warns once and the run starts at step 2.

## GitHub access

Two features talk to GitHub: the base branch taken from an open pull request, and the report's **Dodaj komentarze do PR** button. Both go straight to the REST API — the `gh` CLI is not required (and not used, beyond being one possible source of a token).

- **Reading** (is there an open PR, what does it target, what is its diff) works **unauthenticated on a public repository**, capped at GitHub's 60 requests/h per IP. A private repository needs a token.
- **Posting** the review always needs a token.

The token is looked up in this order, and the first hit wins:

1. `GH_TOKEN`, then `GITHUB_TOKEN` from the environment.
2. The credential git already stores for github.com — any HTTPS push puts one there (Windows Credential Manager, macOS keychain, `git credential-store`). Asked with `credential.interactive=false`, so a missing credential can never pop a prompt mid-review. Asked twice: once carrying the repository path, which is the only shape a `credential.useHttpPath=true` store matches, then once with the bare host.
3. `~/.netrc` (`_netrc` on Windows) — the `machine api.github.com` entry first, since that is the host these calls go to and the one a netrc written for the API names, then `machine github.com`, and only if neither is present the `default` catch-all. An explicit GitHub entry always outranks `default` whatever the file order, because handing another service's catch-all secret to GitHub is the one mistake this order exists to prevent. This is the first source that can answer for a repository cloned over SSH, since `git@github.com:` remotes never write an HTTPS credential.
4. gh's own `hosts.yml` (`GH_CONFIG_DIR`, `XDG_CONFIG_HOME/gh`, `%AppData%\GitHub CLI`, `~/.config/gh`) — so a machine that was once authenticated with gh keeps working after the binary leaves the PATH.
5. `gh auth token`, if the CLI happens to be installed.

None of these can be conjured for a private repository that has never been authenticated from this machine: there, `GH_TOKEN` is the answer.
The report says which of the two it is — a token was found and refused, or none was found at all — because a private repository answers an anonymous call with the same 404 it gives a token that cannot see it, and only one of those is fixed by setting `GH_TOKEN`.

The first hit is not final when GitHub refuses it: a 401 is asked once more with the next source that holds a different token, and the one that works is kept for the rest of the process. A stale `GH_TOKEN` exported in the shell no longer hides a valid stored credential. The answer names the sources and never a token: `GH_TOKEN was rejected; used git credential`, or `GH_TOKEN was rejected; git credential was rejected too` when nothing works.

The value is never logged and never passed on a command line: it reaches the request child on stdin. A repository whose remotes do not point at github.com is never asked and never warns.

## HTML report

The default output is one self-contained page — inline CSS and JS, no fonts, images or CDN requests — so it opens straight from disk over `file://` and survives being copied or attached somewhere else.
It follows the reader's light/dark theme, and a button in the top right corner of the header switches between the two by hand — the pick lands in `localStorage` under one key shared by every report, and is applied before the first paint so a remembered theme never flashes the other one.
The heading names the branches the review compares; when an open pull request was found, its own title and number go under them, and the title is appended to the page's `<title>` as well — the browser tab is where the branch names alone say the least.

- **Code snippet** (not under `--light`) — every finding carries a collapsible view of the cited lines with three lines of context. When those lines changed, it is a side-by-side diff like GitHub's split view: the file before the change on the left under its own line numbers, after it on the right, the k-th removal facing the k-th addition inside a change block and a blank cell facing whatever has no counterpart. Each side scrolls horizontally on its own. A snippet with nothing changed in it (a folder review, or a finding on a line the diff left alone) stays a single column. A switch in the snippet header swaps between the cited lines and the whole file; the full view renders under the same rules — split diff when the file changed, single column when it did not — highlights the cited lines, scrolls inside its own box and opens on the first highlight. Files over 3000 lines are not embedded, and their switch says so.
- **Pokrycie checklist** (only under `--with-checklist`) — a collapsed section under the findings: one row per analyzed file with its `<checked>/<total>`, opening to every checklist item the reviewer walked, marked ✓ compliant, ✗ reported or ○ unverified. A file that did not finish its walk shows its count in the High colour. It is the one part of the page no filter touches, and a report with no findings still carries it.
- **File tree** — the sidebar maps the whole change, not the review: every path in `git diff --name-status` between the base and the reviewed branch (or in the index, for a staged review), nested by directory, with chains of single-child directories folded into one row the way GitHub folds them. The name says what the change did to the file, in the diff's own colours: green for a file it introduced, yellow for one it only touched (a rename or a copy included — it appears solely under the name the change leaves it with), struck-through red for one it removed. A deleted file is otherwise left out, since it is not part of the structure the change ends with, unless it drew a finding — no finding is ever left without a row. Whether a file drew one is the icon's job instead: a file written about is marked with the severity badge of the worst finding the current filters leave in it, the same 🟤🔴🟡⚪🔵 the finding itself carries, followed by how many there are. Every row reserves the slot whether or not it fills it, so one icon never pushes its neighbours' names out of line. The counts and the badges move with the filters, the structure does not, and a file with nothing to show keeps its row. Clicking a file with findings opens and flashes its section. A folder review has no diff, and an older report was rendered before the tree carried one, so both fall back to the files that were reported on.
- **Severity filter** — one toggle chip per severity present in the report, with a count.
- **Rule filter** — a two-level checkbox tree: instruction file, expanding to its concrete rules. Toggling the file toggles all of its rules; a partial selection shows an indeterminate parent. A finding stays visible while at least one of its rules is selected, so a finding citing two rules survives either way.
- **Grouping** — `Pliki` (one collapsible section per file, in report order) or `Globalnie` (one flat list sorted by severity, then path); the flat list labels each finding with its file.
- **Accepting** — `Akceptuj` collapses a finding to its head line, marks it as belonging to the pool that goes to the PR (`✓ W puli komentarzy PR`) and turns itself into `Cofnij akceptację`, which restores the previous state. The toolbar shows `Zaakceptowane: N`; the accepted ids live in `localStorage` next to the ignored ones. That pool is the only thing **Dodaj komentarze do PR** sends — nothing accepted means no comment is posted.
  Next to the count, `Kopiuj ID` copies the bare ids of the accepted findings, comma-separated and in report order — the same list the PR command carries in `--include`, for anyone assembling that call by hand. It is disabled while the pool is empty, and says `Skopiowano` or `Nie udało się skopiować` for a moment afterwards instead of leaving the press unanswered. The command block itself is plain selectable text: select a word or a fragment of it like anywhere else on the page, and use `Kopiuj polecenie` for the whole line.
- **Ignoring** — `Ukryj` hides one finding and updates every count; the toolbar shows `Zignorowane: N` and `Przywróć` brings them all back. Ignored ids are stored in `localStorage` under a key namespaced by the report's file name, so they survive a reload and never leak between reports.
- **Context menu** — right-clicking anywhere in the report opens a one-item menu, `Przywróć ostatnio ukryte znalezisko`, which does what the toolbar's `Przywróć` does without aiming at it; the item is disabled while nothing is hidden. Escape, a click elsewhere, scrolling or resizing closes it, and Shift+right-click still opens the browser's own menu.
- `Wyczyść filtry` re-checks every facet without touching what is ignored. Severity and rule counts are totals over everything not ignored — they react to hiding, not to filtering, and `Widoczne: X z Y` is what tracks the active filters.

Report text reaches the page as JSON data and is written into the DOM with `textContent`, so a finding quoting markup can never become markup; backtick spans render as `<code>`.

## Report format

The Markdown below is the report under `--only-md` and the intermediate representation the HTML is rendered from, so its structure is a contract — `render-report.cjs` parses it, and a deviation both degrades the HTML and makes the renderer keep the `.md` next to it as a signal.

Always Polish, findings only — no intros, summaries or closing remarks.
Header line: `# Code Review: <branch> → <base> | <YYYY-MM-DD> <HH:mm>` (staged variant: `# Code Review: staged (<branch>) | ...`).
One `## <file path>` section per file with findings.
Each finding is one block describing exactly one violation of one rule at one location — several violations never share a block.
The severity is a bold lead line; the other seven fields (four under `--only-md`, which has no PR comment to write) follow as bullets, each on its own line, with one blank line before every block so each finding renders as its own vertically spaced section:

    🔴 **High**
    - **Linia:** 87
    - **Problem:** Gałąź błędu efektu kończy się `EMPTY`, więc porażka żądania nie dociera do reduktora
    - **Reguła:** ngrx-effects#5
    - **Expected Result:** `catchError` zwracający `of(loadUsersFailure({ error }))` wewnątrz `switchMap`
    - **PR Problem:** The `loadUsers$` effect swallows the failure: its `catchError` returns `EMPTY`, so no failure action ever reaches the reducer. The `loading` flag stays `true`, the spinner never stops and the user is told nothing.
    - **PR Expected:** A failed request should end in a failure action that clears `loading` and fills the error state. Return `of(loadUsersFailure({ error }))` from `catchError` inside the `switchMap`, handle that action in the reducer and render it through the existing error branch of the template.
    - **PR Locations:** `user-panel.effects.ts` → `loadUsers$`, `user-panel.reducer.ts` → `loadUsersFailure`, `user-panel.effects.spec.ts` → failing-request case

`**Reguła:**` holds the `<id>#<n>` address of the violated checklist item — the address the checklist block ticks — and `render-report.cjs` prints the item's own words in its place; an address the rulebook does not hold is a parser warning.
A finding no checklist item covers (the cross-file pass, a `CLAUDE.md` rule) names its source in prose instead: `CLAUDE.md → brak console.log`.
`PR Problem`, `PR Expected` and `PR Locations` are the only English fields, written for the PR comment and used nowhere else on the page; an `--only-md` report leaves them out.
They are written for a reviewer who never opens the report: `PR Problem` gets two sentences (what is wrong + the consequence), `PR Expected` two to three (the target state + how to reach it), and `PR Locations` lists every file and symbol the fix touches — every concrete name the Polish fields propose has to appear in them.

Severity: ⚪ Low · 🟡 Medium · 🔴 High · 🟤 Critical · 🔵 Missing Unit Test.
A missing spec is 🔵 whichever item flags it.
Every file's part also carries its ticked checklist and coverage marker as HTML comments, and the finished report keeps them only under `--with-checklist` — see [Checklist coverage](#checklist-coverage).
Line numbers refer to the file's real content (as the Read of the file's `contentPath` numbers it), never to diff hunk numbering.
The context script additionally precomputes each file's changed-line ranges (`changedLines`, from `git diff -U0`) as the authoritative list of lines the diff touched, and carries the source path of a renamed file (`oldPath`, from the rename pair `git diff --raw` reports) so the rename can be checked against the naming rules.
No findings → the report is the single line `Nie wykryto problemów.`; empty diff → `Nie wykryto zmian do analizy.`

## Mechanics

`scripts/review-context.cjs` (Node, zero dependencies) does all deterministic work: base-branch detection, changed-file listing, changed-line ranges, file-kind matching, report paths, the files the reviewer reads and a ready-to-run search command.
It writes the full context to `cache/<branch>/.review-context-<kind>.json`, in the cache folder of the run's first target, and prints only a summary (`contextPath`, `errors`, `warnings`, the one `workflow` call, and per target its counts, paths, base and assembly command, never a per-file list), which the skill then Reads — tool output can be compressed on its way into the conversation, a Read file is not. A four-branch summary used to print 31 kB, past what the harness shows inline.
`DOH_TIMING=1` prints how long each phase of the build took on stderr (`rulebook`, `targets`, `scan`, `bundles`, `stack`, `write`), and every build keeps the same numbers in its context file (`timings`, milliseconds per phase). The duplication scans of all targets run in one call, side by side (`scanTargets`, up to four jscpd processes, half the CPUs): one target took 36 s, 29 s of it jscpd, and four ran one after another.
It also writes each target's import ledger (`<report>.imports.txt`, one `<file>:<line> → <specifier>` edge per line, read from the reviewed revision) for the cross-file layering question; files in a language it has no extractor for are named on a `# not parsed` line.
It writes each target's work folder (`<report>.work/`, the context's `workDir`): every reviewed file's content in the reviewed revision (`contentPath`) and its own section of the target's diff (`diffPath`), both taken from git once and Read by the reviewer file by file.
Next to them sits each file's bundle (`bundlePath`, `NN-<name>.bundle.md`): its plan with every item's text under its address — so the reviewer takes every address from the bundle instead of numbering anything itself — the facts and probe hits bound to those items, the consumers of its exports and its jscpd candidates.
The cross-file pass has a bundle of its own (`crossBundlePath`): the facts that span files, the target's files with the names of their content and diff (the pass follows a walk it did not make when windows walked the files, so it opens what a question needs from this list), the items that pass reports under, the candidates.
The pass gathers everything it needs in one message of parallel reads and searches, and a second round only follows a lead the first opened.
The facts behind the bundles are in `facts.json` (`factsPath`), which the part check reads.
A folder review reads the working tree, so its `contentPath` is the file itself and it has no diff.
`target.snapshotDir` is the reviewed revision as plain files, which the walkers search with the Grep tool: a branch target's tree, exported once for the duplication scan, is kept in `<codeReview>/s/<time>-<n>/` (short, against Windows' path limit) and removed by the assembly, or after a day by the next run; a staged or folder review searches the project itself. Only a target without it uses `target.commands.grep`, which searches the reviewed revision - in a repository of several projects only the ones the review reaches - into a file of that folder and prints only the match count and the file's path.
A resumed run rewrites the work folder but keeps the drafts of parts the check refused and the run never wrote, listed in `target.resume.drafts`.
Next to the context it writes `checklists/<kind>/<id>.md` (the catalog entry's `numberedPath`), a copy of every instruction the run walks with the items its plans walk, kept for a lookup of one item, and `rulebook-notes.md` (`rulebookNotesPath`), the preambles the reviewer reads before the first file.
`scripts/rulebook.cjs` loads the kinds and their item keys, `scripts/repo-facts.cjs` computes the facts from the whole reviewed revision (export consumers, a barrel nobody imports through, a guard no route uses, a pipe used in one template or none, i18n keys missing, unused or duplicated, relative imports that leave their area, repeated literals and conditions, one label mapping implemented twice, NgRx action trios and loading flags, spec inputs and outputs, snapshot placement, an area routed from both `shared/routes/` and `shell/`, a models module imported past its barrel, an API interface that mixes camelCase and snake_case fields, a component, directive or pipe that injects the `Store` or a data-access class, a state slice registered under a string literal, route parameters read by hand without `withComponentInputBinding()`) and the answers to second questions (`answer`), and runs the probes, and `scripts/review-bundle.cjs` binds both to plan items and renders the bundles.
A fact binds to the first item of the file's plan whose `facts` names its kind; one no item names is listed under `## Fakty spoza planu (bez wymogu)` and requires nothing.
When the facts could be drawn from part of the repository only (a size limit, a git failure), every fact merely points, like a probe hit.
A write failure there drops the targets it concerns, and a run with no target left exits 1.
It runs the [duplication scan](#duplication-scan) through `scripts/duplication-scan.cjs`, which fetches jscpd with npx at run time instead of depending on it.
Branch reviews never touch the working tree: the file list comes from `git diff --raw base...branch`, and every file's content from its blob in that list, read through one `git cat-file --batch`; staged reviews first run `git add .`, then read the index blobs of `git diff --cached --raw` the same way.

`scripts/check-part.cjs` (Node, zero dependencies) checks the report's part files against the context, with the grammar `render-report.cjs` parses.
As a PreToolUse hook registered in the plugin's `hooks/hooks.json` it runs on every Write or Edit of a `<report>.partNN.md` file: a failing part is not written (exit 2), and the reviewer gets the list of problems back.
The plugin registers it, not the skill's frontmatter, because frontmatter hooks stop after a compaction: the parts written after one used to pass unchecked until the assembly refused them.
Outside a run it finds no context and returns at once.
It also sees every Bash command of the review and refuses one that writes a part — a redirect or heredoc into it, `tee`, `cp` or `mv` onto it, `sed -i` on it, a `cd` into the report's folder followed by any of these — since the check would never see that part.
It refuses, too, a command that prints a reviewed file, its diff or its bundle (`cat`, `head`, `sed`, `awk` and 23 more readers, over the files of every run whose work folder still exists, with braces, globs and `for` loops expanded): shell output may reach the reviewer compressed and without the line numbers a part cites.
`grep` and `wc` pass, and so does `sed -n '<N>p' <file>` for a line longer than the 2,000 characters Read shows.
While a branch review runs, it also refuses a shell read of another revision: `git grep`, `git show`, `git diff`, `git cat-file`, `git blame`, `git log -p`, and a recursive `grep`/`rg`/`ag` of the project's working tree outside the run's own folders - the working tree holds whatever is checked out, in a review of stacked branches another part of the stack, and 19 lookups of a 188-file run read it (2026-10-30). The refusal names each target's `snapshotDir` and commit. A staged or folder review, whose snapshot is the project itself, is never refused.
A part that fails is saved as a draft, `<workDir>/<stem>.partNN.draft.md`, so a fix is an Edit of the lines named instead of the whole part sent again: after every Edit of a draft, the skill's PostToolUse hook checks it again and, once it passes, moves it into place together with the drafts waiting behind it; `--context=<contextPath> --promote=<draft>` does the same by hand.
A part written less than 2 seconds after the part before it, unless both belong to one batch of `target.batches` (see [Token cost](#token-cost)), lands with a note (`jedna część na odpowiedź`): one message writes one batch, with the next batch's Reads riding along. Until 0.27 it was refused, and came back unchanged one response later - 5 of the 32 refusals of a 188-file run, and 4 more parts refused behind them.
A part refused only because an earlier part of its window is missing is told so and nothing else: its draft lands by itself once the earlier part does - after that part's draft is fixed, or when it is written whole (the PostToolUse hook promotes the drafts waiting behind every part that lands). `--promote` of a draft that is gone because its part landed says so and exits 0 (it printed ENOENT).
Before the check, the hook writes in what the script knows and the walker left out: a prepared verdict, the `OK (brak wystąpień - zamknięte przez skrypt)` line of the items the script closed (into the instruction's `BRAMKA` line when the walker gated it), and the coverage marker; and it narrows a `brak wystąpień` or `BRAMKA` range written across a number the file's plan does not walk.
Run with `--context=<contextPath> --report=<reportPath>`, it checks the whole target before the assembly and exits 1 on any problem, which leaves the parts on disk; once everything passes it rewrites the numbers of every coverage marker from the block above it, so a miscounted marker is never a refusal, sets the fixed severities (see [Instructions](#instructions); `severityInSpec` in a spec file) on the findings, folds a defect reported twice into one finding, and prints the target's coverage line.
Folded are two findings of one file on the same lines under the two sides of a `sameAs` pair (one requirement, so one finding naming both), and a template's finding into its class's under a `companion` pair when both name the same identifiers - the class's `**Problem:**` names the template and its lines, its `**PR Locations:**` the template: a five-target run reported two such pairs as four findings (2026-10-30).
The coverage line counts a file whose only open items are prepared verdicts, or reasons naming a tool not run or the running application, as walked in full, and names those items: part-1 of that run read 60/63 over three dialog items only the running app answers.
`--context=<contextPath> --assemble-all` (the context's `commands.assembleAll`) assembles every target of the run in turn, each in a child process so one that fails leaves its parts and the next still runs, and once all of them passed prints the run's terminal summary between `=== PODSUMOWANIE (Step 5) ===` and `=== KONIEC PODSUMOWANIA ===`: per target the report, its base and where it came from, the renderer's `severity:` and `stos:` lines, the coverage line, what the assembly fixed or folded, every renderer warning, the `--light`, `--since-last` and resume notes, then Step 1's warnings (`runWarnings` in the context). The conversation prints that block as it is: written by hand, the summary of a five-target run left two of its warnings out.
The same block is kept beside the context (`<context>.summary.md`) and named on a `SUMMARY_FILE <path>` line after it, and a run of several targets with HTML reports gets one `index.html` in its run folder that links every report with its severity counts.
It holds the part numbering and order, a checklist block covering exactly the file's plan, verdict lines that name their evidence (never another item's address), a finding behind every `NARUSZENIE`, at most one item of each instruction per finding (two items of one checklist are two defects, so two findings) except for a `findings: per-file` instruction, which is instead one finding per file, gates only where an instruction declares one, and cited lines that exist in the file.
An OK's evidence answers one item: lines of the file (`OK (L12, L18)`), never a span of half or more of a file of 20+ lines nor a line past its end, or the path of an existing file that meets the requirement (`OK (tests/a.spec.ts)`), looked up from the reviewed file's folder, the facts' root or the context's `project` root.
Only `OK (brak wystąpień)` closes a range of items, since lines that answer one item say nothing about the next - and the path of a file meeting a `findings: per-file` instruction closes a range of its items (`test-coverage#1-6 — OK (tests/a.spec.ts)`), whose items are facets of one requirement.
An OK may name an address of the item's `handoff` beside its own evidence; any other address is a deferral, refused, and the refusal names the addresses the item hands off to.
From `facts.json` it holds each item to what its bundle showed: `NARUSZENIE`, or an OK with `fakt nie dotyczy:` against a `FAKT` (never `NIEZWERYFIKOWANE`), every line a fact or probe points at cited by a clean verdict, no `brak wystąpień` where lines are pointed at, `drugie pytanie:` where the item asks one, and a line of its own for such an item.
A `NIEZWERYFIKOWANE` reason starts with `narzędzie:`, `poza recenzją:` or `działająca aplikacja:`, and a `poza recenzją:` path must exist and lie outside the review.
An OK on the lines that a finding of its `sameAs` partner breaks is refused: one defect breaks both items, so the item joins that finding with a `NARUSZENIE`.
An item with a prepared verdict (`gotowy werdykt:`) takes that line word for word or a `NARUSZENIE`, never an OK.
The cross-file part's `<!-- unverified:` block holds exactly the items left `[ ]` in 3 or more file parts, prepared ones aside, each once, never with `BRAMKA`, and every `NARUSZENIE` there has a finding of that part.
A finding of the cross-file part whose lines a file part's finding already covers, under the same address or its `sameAs` partner, is refused; a part whose two findings over the same lines name the two sides of a `sameAs` pair is written with a note asking to merge them.

`scripts/review-hooks.cjs` (Node, zero dependencies) holds the skill's other hooks, one `--event` each; none of them ever breaks a session, since a failure ends in no output.
`--event=read` runs before every Read.
Reading a run's context or one of its bundles ties the session to that run; before the cross-file bundle is read, its live section is rewritten from the parts on disk — what the file parts already report, and which addresses the `<!-- unverified:` block must answer; with item dedup on (the default) a file bundle's Read is pointed at a copy in which an item an earlier bundle showed is a reference to that bundle.
`--event=draft` runs after every Write or Edit and promotes a draft that now passes, and after a part written whole the drafts waiting behind it.
`--event=search` runs before every Grep and Glob: while this session reviews a branch, a search of the project's working tree goes to the same path in the target's `snapshotDir` - the reviewed commit as plain files - through `updatedInput`, and a path that commit lacks while the checkout tracks it is refused. The target is the one whose bundle the searching agent read last; a search of the run's own folders, of an untracked folder (`node_modules`) or outside the project is left alone.
`--event=compact` runs when a session is compacted, called by the plugin's shared `scripts/compact-hook.cjs` from `hooks/hooks.json`, since a skill's frontmatter cannot register a SessionStart hook.
The same hook asks implementNewFeature's `scripts/pipeline-hooks.cjs`, so a session driving both skills gets both notes.
It names the target and where it stands, the Reads that resume it (the next batch, the cross-file pass or the assembly), the drafts waiting, the lines of `SKILL.md` between the re-attached head and the `<!-- one-time:start -->` marker to read again, and the walk card (`references/walk-card.md`).
Its state is one small JSON file per session.

`scripts/render-report.cjs` (Node, zero dependencies) parses the assembled Markdown report and renders the HTML page, then removes the Markdown — but only after a warning-free parse.
Run it by hand with `node scripts/render-report.cjs --report=<path.md> [--project=<repo root>] [--mode=branch|staged|folder] [--branch=<name>] [--base=<name>] [--stack=<path.stack.json>] [--out=<path.html>] [--keep-source] [--only-md] [--with-checklist] [--light]`.
`--stack` names what the context script wrote next to the report of a stacked target - a branch whose later parts are targets of the same run, each based on the one before (`stackTip` in the summary): the lines of its files those parts change, read off `git diff -U0 <revision> <tip>`. A finding on such lines is marked `↻ zmieniane dalej w stosie` on the page, and the renderer prints `stos: <n> …`: part-3 of a five-part stack was reported for a function part-5 completed (2026-10-30). The assembly passes it and removes the file.
`--with-checklist` also adds each item's rule text from the rulebook, after the verdicts are parsed, so a rule's own wording never reads as a verdict.
Without `--with-checklist` it first cuts the checklist blocks, coverage markers and the `<!-- unverified:` block, so the page has no **Pokrycie checklist** section and a Markdown it leaves behind (a drift, `--keep-source`) carries none either; `--only-md` does only that cut, in place, and renders nothing.
`--light` then cuts every ⚪ **Low** finding and a file section that loses its last finding to the cut — before the parse, so the page, the warnings' line numbers and a Markdown left behind (or the `--only-md` report) read the same text — and attaches no snippet (see [Light runs](#light-runs)).
Under `--with-checklist` it reads the per-file checklist blocks and coverage markers too, and reconciles them: the ticks are recounted, and a short walk, a missing or malformed block or a marker the ticks contradict warns (and keeps the Markdown), while `<!-- coverage: <path> mechanical -->` is the complete proof for a file the mechanical-change gate narrowed to its two questions. Any other multi-line HTML comment in the report is swallowed whole instead of being read as findings.
Every finding — except under `--light` — also carries a collapsible code snippet showing the cited lines with three lines of context, highlighted in the finding's severity colour.
The cited lines come from `**Linia:**`: bare numbers and spans, plus the other spellings of the same list (`L12`, an em dash or minus sign between the ends, `;` between entries, backticks); a note in parentheses is set aside whole.
Any other entry warns and names itself, and a field that points at no line at all warns too.
`--mode` decides what the snippet is: `branch` reads `git show <branch>:<path>` plus `git diff -U0 <base>...<branch>`, `staged` reads the index plus `git diff -U0 --cached`, and both render a real before/after split diff; `folder` (and a missing `--mode`) renders the working-tree file with no diff markers.
The old-file line numbers the left side prints are derived from the `-U0` hunk headers, which state how far the old numbering runs ahead of the new one from each hunk on.
The full source of every file with a finding is embedded once per file, so a file with four findings carries one copy, not four.
Files longer than 3000 lines are left out and the `Cały plik` button reports the count instead — the fragment still renders.
`--project` names the root the report paths are relative to; when it is omitted the root is recovered from a report living under `<project>/.claude/doh/`, and a file that cannot be read simply renders without a snippet.
It accepts the severity lead line with and without a leading `- ` (reports written before `ee76300` use the dashed form), and reads `**Reguła:**` as `<id>#<n>` addresses, and — in older reports and prose rules — whether the instruction is named with its `.md` extension, without it, or replaced by the violated point's name.

`scripts/github.cjs` (Node, no dependencies) is the only place that talks to GitHub: the owner/repo read off the remote URL, the token lookup, and the three calls the skill needs (find the open PR, read its diff, post the review).
`fetch` is asynchronous while every script around it is not, so the request runs in a child copy of that file — the parent hands it a JSON request on stdin and reads the JSON response off stdout, which keeps the calling scripts synchronous.

`scripts/post-pr-comments.cjs` (Node, no dependencies) posts the *accepted* findings of a rendered HTML report as a PR review.
The report page cannot do it itself — a `file://` page has no GitHub credentials — so when an open PR exists for the reviewed branch the renderer adds a **Dodaj komentarze do PR #n** button that hands over the ready command, carrying the accepted pool of that browser as `--include=<ids>` — those findings, and only those, are posted.
Finding the PR needs no credentials on a public repository; a private one needs a token for the lookup as well, and posting the review always does (see [GitHub access](#github-access)). When the lookup cannot run, the reason is printed to stderr *and* shown on the report page itself, so a missing button is never left unexplained.
Run it by hand with `node scripts/post-pr-comments.cjs --report=<path.html> --include=<ids> [--project=<repo root>] [--pr=<number>] [--dry-run]`.
`--include` is the accepted pool and the only thing that ever reaches GitHub: a finding nobody accepted is never posted, and a command without `--include` refuses to run. `--all` is the deliberate way past that for a command run by hand with no page to accept anything in, and only then does `--exclude=<ids>` mean anything.
A comment body carries the finding's English `PR Problem` and `PR Expected` wording (`**Expected result:** …`) plus its `PR Locations` list (`**Where to change:** …`), so the reviewer sees what is wrong, what the result should be and which files and symbols the fix touches — but no severity, no violated rule and no Polish; the Polish report keeps all of that for the reader.
Findings anchored on lines the PR diff shows become inline review comments (a whole cited range becomes a multi-line comment); the rest are listed in the review body, because GitHub rejects an inline comment outside the diff. Reviews are posted in batches of 50 comments. A summary too long for one review body (GitHub caps it at 65 536 characters, which a folder review of a large area can reach) is split across further reviews, and the posts are spaced a second apart so GitHub's secondary rate limit does not land half of them. If one is refused anyway, the message says how many already reached the PR.

The button is tied to the *branch*, not to the review mode: a `staged` or `folder <path>` review run on a branch that has an open PR gets it too.
That is intentional but worth knowing — those modes review code the PR diff need not contain, so most or all of their findings end up in the review body rather than pinned to lines.

Nothing the pull request already discusses is posted again. Before posting, the script reads the PR's review threads (resolved ones included) and its review and conversation bodies, and skips a finding that sits on the same file within five lines of a thread and says the same thing (one backticked identifier in common, or most of its words), or whose text an earlier post already carried. The skipped ones are listed with their thread; `--no-dedupe` posts everything.

## Lookups for other agents

An agent that fixes findings - implementNewFeature's review step, a fixPr worker - needs a finding and the words of its rule, not the report page or the rulebook:

- `scripts/findings-for.cjs --report=<raport.html|raport.md> [--ids=<id>,…] [--severity=<level>+<level>]` prints the findings as text, one block each (`## <id> <severity> <file>:<lines>`, then `Reguła:`, `Problem:`, `Oczekiwane:`), and `UNKNOWN <id>` for an id the report lacks.
- `scripts/rules-for.cjs --project=<project> --ids=<id#n>[,<id#n>…]` prints the text of those rules from the rulebook a review of that project loads, and `UNKNOWN <id#n>` for an address it does not hold.
- `references/nested-run.md` is the card of a pipeline agent that runs a review between its own steps: the context with `--windows=all`, the `dispatch-plan.cjs` loop, the assembly, then these two lookups - without loading the skill into a context it keeps for the fixes that follow.

## Static checks

Some checklist items are settled by a linter, not by judgement: whether a component uses `OnPush`, whether a forbidden call appears. An item a tool settles costs no walk and gets the same answer every run, so Step 1 runs those tools after the facts and before the bundles. The contract is `references/static.md`; the code is `scripts/static-checks.cjs` (the runner), `scripts/static-builtin.cjs` (29 checks no linter rule expresses) and `static/eslint-plugin-doh.cjs` (the plugin's own 19 ESLint rules, loaded as `doh/`).

`static/static-map.json` names the items and their entries: it covers 187 of the 504 checklist items - 26 the script closes outright, 117 partly (`partial`: the clean half is printed as `statyczna: czysto - <rules>` and the walker skips it; for 56 of them the map's `rest` replaces the item text then, so the walker reads only what is left - the line ends `(powyżej tylko reszta reguły)`) and 44 as pointers only. It holds 211 ESLint entries (about 175 of them `no-restricted-syntax` selectors, 3 type-aware), 44 builtin checks and 7 stylelint entries - every type-aware and stylelint entry is a pointer, so a project without types or stylelint loses no closed item. A `decides` item with no hit on a changed line is closed by the script (`OK (statyczna: czysto - zamknięte przez skrypt)`); a hit on a changed line is printed under the item as `STATYCZNA L<n>: <rule> - <message>` and the part check accepts only `NARUSZENIE` there. On a 51-file target the stage decided 57 file items and added 6.6 s to a 53 s Step 1; a 300-file calibration run took 40 s.

The engines are the reviewed project's own: ESLint, its parsers and plugins are resolved from the project's `node_modules`, and nothing is installed or downloaded. A project without ESLint, or a rule its installed plugin does not have, only means the item is walked as before. The project's own ESLint config is not loaded: only mapped rules run, so the result does not depend on what the project turned on.

A project adds or overrides entries in `.claude/doh/static/static-map.json` (same format, beside `.claude/doh/instructions/`): an address there replaces the plugin's entries for that item, and `[]` removes them. `--no-static` turns the stage off for a run.

The same rules can run before the review: `node scripts/static-checks.cjs --emit-config=<path> --project=<dir>` writes them as a standalone flat config the project imports into its own `eslint.config.mjs` (IDE, pre-commit, CI), with a copy of `eslint-plugin-doh.cjs` beside it. `node scripts/static-gate.cjs --project=<worktree> --base=<ref>` runs the `decides` checks over the lines a worktree changed since its base (uncommitted and untracked files included) and prints each hit as `path:line  rule - message  [item]`, exit 1 when there is one; fixPr's gate runs it as the `static checks` step of a project whose `.claude/doh/checks.json` says `"static": true`.

The limits:

- Type-aware entries (`needsTypes`) are off by default and run only with `--static-types`, and only when the reviewed revision is the working tree (a complete tree with its tsconfigs), in an ESLint run of their own: on an Angular workspace that run took 40-55 s for 2-50 files (190 s with 14 type-aware rules) against 4-7 s untyped, so it has its own timeout (240 s) and a failure, a timeout or a file no tsconfig includes skips only those entries. A revision read from git objects skips them. A rule that needs `strictNullChecks` is skipped on a file whose tsconfig lacks it.
- stylelint entries run only in a project that has stylelint (a `.scss` file also needs `postcss-scss`); most projects have neither, so they only point next to the builtin `scss-*` checks and are never an item's only verdict.
- Only hits on changed lines count; the review reports nothing on lines the diff left alone.
- Inline `eslint-disable` comments are honoured: a suppression is the author's stated decision, and `best-practices#22` reviews the comment itself.

## What reviewers already said

The DPXN-11967 stack of 2026-11-06 collected 24 review threads after its review; 9 sat on code the review never read, and four named rules the rulebook already held. Four parts close that gap:

- **Freshness.** Every review records the commit it read (`revision` in the branch's `cache/<branch>/.last-review-branch.json`). `scripts/review-freshness.cjs --branches="a;b" [--bases="a=master;b=a"]` names the commits and files newer than it - only the pull request's own, not a rebased base's - and the command that reviews just those (`--since-last`). fixPr warns with it before every run.
- **Pattern hints.** `scripts/pattern-checks.cjs` runs narrow checks on the lines a diff adds - a signal read twice in a template (`component-template#2`), `switchMap` over a command (`ngrx-effects#7`), `as unknown as` and an empty `toHaveBeenCalledWith()` in a spec, `::ng-deep` outside `:host` and a repeated class, dialog data in a non-private field - and the file's bundle lists them under `## Wzorce wykryte skryptem`, each with the item the walker confirms or drops. Never a finding by itself.
- **Lessons.** `scripts/pr-lessons.cjs` turns what reviewers asked for into the project's own rules, `.claude/doh/local/pr-lessons-<spec|ts|html|scss|i18n|any>.md`, which every review loads. fixPr offers its agents' `lessons` after a run; `/doh:codeReview --learn-from-prs=<n>` distils the threads of the last closed pull requests (`--action=history`, then `references/lessons-agent.md`). A lesson the rules already carry is marked and not added twice; the user picks. `--action=offer` writes that list to a file with the command that adds the new ones, for a run that asks nobody (fixPr's summary names the file).
- **Sibling actions.** The cross-file pass asks a sixth question: the same operation as a bulk action and per row (or in two menus) is disabled by the same precondition, and each tooltip, disabled reason and key names its own operation.

The rulebook gained `feature-component#17` (dialog data), `i18n#13` (a nullable value in user text), `unit-tests#30` (a blocked path asserts the action did not happen), `ngrx-reducer#19` (dead state) and `component#28` (a shared component's behaviour change is opt-in); `ngrx-effects#7` now keeps `switchMap` to reads.

Tests: `node --test skills/codeReview/scripts/review-context.test.cjs skills/codeReview/scripts/rulebook.test.cjs skills/codeReview/scripts/repo-facts.test.cjs skills/codeReview/scripts/review-bundle.test.cjs skills/codeReview/scripts/render-report.test.cjs skills/codeReview/scripts/check-part.test.cjs skills/codeReview/scripts/review-hooks.test.cjs skills/codeReview/scripts/score-review.test.cjs skills/codeReview/scripts/post-pr-comments.test.cjs skills/codeReview/scripts/github.test.cjs skills/codeReview/scripts/duplication-scan.test.cjs skills/codeReview/scripts/mechanical.test.cjs skills/codeReview/scripts/review-windows.test.cjs skills/codeReview/scripts/static-checks.test.cjs skills/codeReview/scripts/static-builtin.test.cjs skills/codeReview/static/eslint-plugin-doh.test.cjs skills/codeReview/static/static-map.test.cjs`
(paths are listed explicitly because PowerShell does not expand globs for native commands).
The tests that run ESLint itself need a project that has it: they run only with `DOH_STATIC_TEST_PROJECT=<a project with node_modules/eslint>` and are skipped otherwise.
