# codeReview — the cross-file pass

Read together with `target.crossBundlePath` by the conversation that walked the target itself, in the message that writes its last file part (the last bundle's `## Dalej` names both, and after a compaction the hook does); the fresh `doh:codereview-cross` the cross-file brief (`target.crossBriefPath`) sends carries it in its system prompt.
This is point 3 of Step 3 (`references/walk.md`), answered once for the whole target.

After the per-file pass, do ONE cross-file pass over the whole diff, written as part `N+1` (`N` = `target.files.length`): its findings sections, one `<!-- questions:` block and, when the rule below asks for it, one `<!-- unverified:` block — no checklist block and no coverage marker.
That part is written on every target with files — without findings when the pass found nothing, because the assembly refuses a report without it — and its `<!-- questions:` block is never left out: it is how the check knows the pass was made.
A target with `target.decisionsPath` (fixPr's self-review): Read that file with the bundle; a finding that would undo or contradict one of its lines is not raised (the walk's rule, `references/walk.md` Step 3). A target with `target.stackTip`: a question that would call something unused or single-consumer asks that revision first, the walk's way (`symbol-uses.cjs --refs=<stackTip.revision> --worktree=no`).

The pass works from `target.crossBundlePath` (a FIXED IDENTIFIER, like every key of the context JSON), read with the Read tool:
- `## Fakty międzyplikowe` — the facts that span files: repeated literals and conditions, label mappings implemented more than once, relative imports that leave their area;
- `## Pliki celu` — every file of the target by number, with the names of its content and diff (the pass may follow a walk it did not make, so it holds no file in memory: it opens what a question needs from this list, never searches the work folder);
- `## Pozycje, pod którymi przejście raportuje` — the items the pass reports under, with their text;
- the jscpd candidates and the part's template (`## Zapis części`);
- two lists the hook fills in as the bundle is read: `## Już zgłoszone w częściach plików` (what the file parts already report, by address and lines) and `## Otwarte w 3+ plikach (blok unverified)` (the addresses this part's block answers). When it did not, the bundle says so, and you read both off the file parts yourself.

Read the bundle ONCE: what it says stays in this conversation, and a second Read of it adds its whole text to every turn after (67 passes of one month read theirs 167 times).
A file part is never read whole for this pass: the bundle's two lists already hold what the parts report, and where a question needs a finding's own words, Grep the part for its header (`output_mode: "content"`, a few lines of `-A`) - 168 whole parts read by a month's passes came to 3.7M characters, and 23 of 74 passes went past 150k tokens.

A cross-file fact is a lead, like a per-file `WSKAZÓWKA`: open the places it names, and report what the questions below find there.

**One round of lookups.**
What the six questions need from outside the bundle — the copies of every candidate, `target.importLedger`, the files of a derived-data flow or of the views compared, the searches of question 1 — is read in ONE message of parallel calls, then judged together.
A second round follows only a lead the first one opened, never a sweep of files that no fact, no finding of a file part and no question pointed at.

Answer each of these six questions explicitly, against the diff as a whole, and record each answer — and each jscpd candidate's, numbered `jscpd#<n>` in the bundle — on a line of the part's `<!-- questions:` block (the bundle's `## Zapis części` shows it):

    <!-- questions:
    [x] pytanie#1 — OK (12 eksportów: grep po nazwie i wyrażeniu; 3 kandydatów otwartych)
    [x] pytanie#2 — OK (krawędzie księgi importów: 41/41)
    [x] pytanie#3 — OK (przepływ akcji widoku: akcja, reducer, komponent)
    [x] pytanie#4 — NARUSZENIE (src/app/users/user.const.ts:12)
    [x] pytanie#5 — OK (brak wystąpień)
    [x] pytanie#6 — OK (akcja zbiorcza i w wierszu: ten sam warunek, własne klucze)
    [x] jscpd#1 — OK (dane równoległe: pliki tłumaczeń)
    [x] jscpd#2 — NARUSZENIE (part07)
    -->

An `OK` says what was opened and checked, never only the word; a candidate's `OK` names its ground for dismissal (below).
A `NARUSZENIE` points at its finding — `path:lines` of this part's finding, or `partNN`, the file part that reports it.
`NIEZWERYFIKOWANE` takes a reason, as in a file's block.
`<!-- questions:`, `pytanie#` and `jscpd#` are FIXED IDENTIFIERS: the check refuses the part when the block, a question or a candidate is missing, or a line has no verdict.
1. Duplication drift — is the same logic, formatting or literal implemented in three or more places of the reviewed revision, at least one of them written by this diff?
   An existing shared util, component, model or i18n key the diff re-implements counts as one of the places.
   Answer it from three sources:
   - `target.duplicationCandidates` — jscpd's scan of the whole reviewed revision, kept only where the diff wrote at least half of the copy and the block exists at least three times: `path` and `lines` are the copy, `sources` its other copies, `kinds` how it matched (`exact`, `renamed` identifiers, `similar` with a gap).
     Open every copy of every candidate.
     Dismiss one only when the two blocks share no logic: a shape the framework or a generator dictates (a TestBed skeleton, a module or route declaration, a generated `project.json` or `tsconfig`), parallel data (translation files), or — for a `renamed` or `similar` candidate — nothing but syntax, because the blocks call different functions and read different fields (two `ngOnInit`s, each calling its own initializers).
     Renamed local variables and parameters over the same operations are still a copy.
     Report every other one.
     A target without the list was not scanned (its warning says why), and the other two sources then carry the question alone.
   - A search for what a token scan cannot see: for every exported function, class, pipe, directive, validator, util or constant the diff ADDS, look for an existing equivalent in the reviewed revision with the Grep tool over `target.snapshotDir` (or, for a target without one, with `target.commands.grep`, whose file you Read) — by its name, a synonym and the characteristic expression of its body — in the shared folders first (`shared/`, `utils/`, `common/`, `core/`, or wherever this project keeps them).
     Never the working tree or a branch name: in a review of stacked branches they hold another part of the stack.
   - What the file parts already report (`## Już zgłoszone w częściach plików`): a duplication a file's walk named is confirmed here against its other copies.

   Report every copy the diff adds under the code-quality instruction as 🔴 High, anchored on a line of the copy that the diff changed, and name the other copies (`path:lines`).
   Two places are no code-quality finding: when one of them is an existing equivalent the diff re-implements, report it under `architecture#9` (reuse before creating), naming that symbol.
2. Layering — Read `target.importLedger` and walk it edge by edge, together with the edges you noted for its `# not parsed` files.
   Each line is `<importing file>:<line> → <specifier>`, plus `(<resolved path>)` for a relative one; `<line>` is the import's line in that file's `contentPath`.
   Name the layer of the importing file and of the imported module, check the edge's direction AND its form (barrel vs concrete path, per the architecture instruction) against the architecture instruction, and report each forbidden edge at the importing file, on that line.
   A permitted direction does not end the edge's verdict — a legal edge taken through the wrong form is still a finding.
   "No layering findings" may be claimed only after every ledger entry has its verdict.
3. Derived-data flow — does any state field, action payload or component binding carry a value computable from other state?
   Report every station of the flow (the action, the reducer field, the dispatching component), each under its own instruction.
4. Naming consistency — the same concept named differently across the diff's files, or one name reused for different concepts; reported under the code-quality instruction (🟡 Medium), while a plain naming-convention breach is a finding only under the instruction that sets that convention.
5. View consistency (`accessibility#22`: WCAG 3.2.3, 3.2.4, 3.2.6) — when the diff renders navigation, a repeated control or a help mechanism in more than one view (a template, `index.html`, a layout component), compare them: the same navigation in the same relative order, the same function under the same label and icon, the same help link in the same relative place.
   No per-file walk can answer this — each template sees only itself.
   Report each inconsistency under `accessibility#22`, at a line the diff changed, naming the other view (`path:lines`).
6. Sibling-action consistency — when the diff adds or changes an action that has siblings (the same operation as a bulk action and per row, in a toolbar and in a context menu; parallel operations like read/write, load/unload), compare each pair: the same precondition disables both (a row action that stays enabled where the bulk one is blocked), each tooltip, disabled reason and translation key names its OWN operation (a write button carrying the read reason, copied with the code), and the same shape of feedback (toast, result dialog).
   No per-file walk sees both places, and on 2026-11-06 the reviewers of one stack found both kinds by hand.
   Report each mismatch under the code-quality instruction (🟡 Medium), at the line the diff changed, naming the sibling (`path:lines`).

**A defect a file part already reports is not reported again here.**
The check refuses a finding of this part on a file whose part already reports those lines under the same address, or under one the bundle marks `ta sama wada`: remove it from this part.
When the file's finding lacks the other side of a duplication, add that `path:lines` to its `**Problem:**` with one Edit of that part, never as a second finding.

The per-file walks leave some items open for want of what one file holds.
**An item left `[ ]` in 3 or more files' parts is answered once more here, for the whole target**, because what one file could not settle, the files together often can (one name across several files, one view against another).
List exactly those addresses, each once, in one block at the end of the cross-file part — the bundle's `## Otwarte w 3+ plikach (blok unverified)` names them, and without it you count the `[ ]` lines of the file parts yourself:

    <!-- unverified:
    [x] accessibility#22 spójne widoki — NARUSZENIE (index.html:12)
    [x] general#6 importy między obszarami — OK (src/app/users/user.const.ts)
    [ ] component#15 walidatory runtime — NIEZWERYFIKOWANE: działająca aplikacja: komunikat po wysłaniu formularza
    -->

Each line has a verdict of its own, with the same forms and reasons as a file's block, except `BRAMKA`, which closes an instruction per file and so never stands here; a `NARUSZENIE` needs a finding of this part whose `**Reguła:**` names that address.
The check counts the `[ ]` lines of every file part and refuses the cross-file part when the block misses such an address, lists one that is not open in 3 or more files, or lists one twice.
An item with a prepared verdict (`gotowy werdykt:` in the file bundles) stays out: the rulebook answered it, so the bundle's list leaves it out and the check does not ask for it.
The opener `<!-- unverified:` is a FIXED IDENTIFIER: translated, the check sees a plain comment and reports the block missing.
No address open in 3 or more files means no block.

A target whose whole review produced no finding closes with one more part file after the cross-file one, holding the single line `Nie wykryto problemów.` — the per-file parts before it still carry every checklist block and coverage marker, which is what a `--with-checklist` report then shows.
The bundle's `## Zapis części` names that part.

Write the cross-file part — and the closing part, when the target found nothing.
A walker sent with the cross-file brief then replies with the one line its brief names, and nothing else: the assembly is not its step.
The conversation that runs the review Reads `references/assembly.md` in this skill's directory, in the same message as these Writes when it made the pass itself: the assembly comes next.
