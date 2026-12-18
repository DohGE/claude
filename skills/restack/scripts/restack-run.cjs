#!/usr/bin/env node
'use strict';

// /doh:restack from its argument line to its summary: every step of the skill that is a decision
// from a script's JSON, done by a script.
//
// Until 0.39 the orchestrator stripped the flags and mapped them to `restack.cjs` options by a
// list, typed the plan, the climb (twelve flags), the verification and the CI command from values
// of earlier answers, chose what follows from the last part's `status` by an eight-row table,
// wrote the conflict agent's prompt, and composed the Polish plan and summary by hand. Each of
// those was a turn of a model for something a table decides; a climb of five parts was about
// twenty of them.
//
// Usage (PROJECT = the checkout the stack lives in):
//   node restack-run.cjs --action=plan --project=<PROJECT> --args="<the arguments, verbatim>" --language=<language>
//       Step 1 + 2: reads the arguments, keeps the run (`restack-run.json` in the checks folder),
//       runs the preflight and the plan, prints the plan in Polish.
//   node restack-run.cjs --action=climb --project=<PROJECT> [--agent=<agentId>]
//       Step 3 (run it in the BACKGROUND: a climb gates every part). A first climb, or the climb
//       after the conflict agent landed a part (`--resume=yes` is the script's to add). `--agent`:
//       the conflict agent that just ended - its result is read from its end record
//       (scripts/agent-done.cjs) for the summary.
//   node restack-run.cjs --action=summary --project=<PROJECT> [--only=ci]
//       Step 5: the stack verified, the Polish summary (also kept in `restack-summary.md`), and
//       the command that asks CI. `--only=ci`: the CI section alone, once that command has ended.
// Every action prints what the user is told (Polish, to show as it is) and ends with FIXED
// IDENTIFIER lines:
//   AGENT <json>          the conflict agent's call: subagent_type, fallback, description, prompt
//   CI <command>          run it in the background; on its notification: --action=summary --only=ci
//   SUMMARY_FILE <path>   the summary, as a file
//   NEXT <climb|agent|summary|stop>   the last line: what follows

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fixPr = path.join(__dirname, '..', '..', 'fixPr', 'scripts');
const slash = (p) => String(p).replace(/\\/g, '/');
const short = (sha) => (sha ? String(sha).slice(0, 7) : '-');

function parseArgs(argv) {
  const args = { action: '', project: process.cwd(), raw: null, language: 'Polish', only: '', agent: '' };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z-]+)=([\s\S]*)$/);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --action=plan|climb|summary --project=<PROJECT> [--args="..."] [--language=<language>] [--agent=<agentId>] [--only=ci])`);
    if (m[1] === 'action') args.action = m[2];
    else if (m[1] === 'project') args.project = m[2];
    else if (m[1] === 'args') args.raw = m[2];
    else if (m[1] === 'language') args.language = m[2] || 'Polish';
    else if (m[1] === 'only') args.only = m[2];
    else if (m[1] === 'agent') args.agent = m[2];
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!['plan', 'climb', 'summary'].includes(args.action)) throw new Error('--action is plan, climb or summary');
  if (args.action === 'plan' && args.raw === null) throw new Error('plan needs --args="<the arguments, verbatim>" (empty when there are none)');
  if (args.only && args.only !== 'ci') throw new Error('--only takes ci');
  return args;
}

// SKILL.md Step 1: the flags from wherever they sit; what remains is the stack.
function parseRaw(raw) {
  const out = { stack: '', base: '', ontoBase: 'yes', push: 'yes', gate: 'yes', dryRun: false, resume: false, start: '', parentOldTip: '' };
  const branches = [];
  for (const token of String(raw || '').split(/\s+/).filter(Boolean)) {
    const m = token.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) { branches.push(...token.split(/[;,]/).filter(Boolean)); continue; }
    const value = (m[2] || '').replace(/^["']|["']$/g, '');
    if (m[1] === 'base' && value) out.base = value;
    else if (m[1] === 'no-onto-base') out.ontoBase = 'no';
    else if (m[1] === 'resume') out.resume = true;
    else if (m[1] === 'start' && value) out.start = value;
    else if (m[1] === 'parent-old-tip' && value) out.parentOldTip = value;
    else if (m[1] === 'dry-run') out.dryRun = true;
    else if (m[1] === 'no-push') out.push = 'no';
    else if (m[1] === 'no-gate') out.gate = 'no';
    else if (m[1] === 'project') continue;
    else throw new Error(`Nieznana flaga ${token} (znane: --base=<gałąź>, --no-onto-base, --resume, --start=<część> --parent-old-tip=<sha>, --dry-run, --no-push, --no-gate, --project=<ścieżka>).`);
  }
  if (Boolean(out.start) !== Boolean(out.parentOldTip)) throw new Error('--start=<część> idzie w parze z --parent-old-tip=<sha>.');
  out.stack = branches.join(';');
  return out;
}

const checksDirOf = (project) => path.join(project, '.claude', 'doh', 'restack-checks');
const runFileOf = (project) => path.join(checksDirOf(project), 'restack-run.json');

function readRun(project) {
  try {
    return JSON.parse(fs.readFileSync(runFileOf(project), 'utf8'));
  } catch {
    return null;
  }
}

function writeRun(project, run) {
  fs.mkdirSync(checksDirOf(project), { recursive: true });
  fs.writeFileSync(runFileOf(project), `${JSON.stringify(run, null, 1)}\n`);
}

// One call of a fixPr script; its answer is the last line of its output, a JSON object.
function runScript(name, flags) {
  const res = spawnSync(process.execPath, [path.join(fixPr, name), ...flags], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const line = String(res.stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    return JSON.parse(line);
  } catch {
    return { errors: [`${name} gave no JSON (exit ${res.status}): ${String(res.stderr || res.stdout || '').trim().split(/\r?\n/).pop() || 'no output'}`], warnings: [] };
  }
}

const stackFlags = (project, run) => [`--project=${project}`, `--stack=${run.stack}`, ...(run.base ? [`--base=${run.base}`] : [])];
const chainOf = (data) => [data.base, ...(data.stack || [])].filter(Boolean)
  .map((branch) => (data.prs && data.prs[branch] && data.prs[branch].number ? `${branch} (#${data.prs[branch].number})` : branch)).join(' ← ');
const pairOf = (pair) => (typeof pair === 'string' ? pair : `${pair.parent} ← ${pair.child}`);

// SKILL.md Step 2: what the user is told before anything moves.
function planText(data, run) {
  const out = [];
  const preflight = data.preflight && data.preflight.ok === false;
  const failed = (data.errors || []).filter((e) => /^preflight/i.test(String(e)));
  if (preflight && !run.dryRun) {
    return { stop: true, text: ['Preflight nie przeszedł - nic nie zostało ruszone. Popraw i uruchom ponownie:', ...failed.map((e) => `- ${e}`)].join('\n') };
  }
  const stack = data.stack || [];
  if (stack.length === 1 && !(data.prs && data.prs[stack[0]])) {
    return { stop: true, text: `Stos z jednej gałęzi (${stack[0]}) bez pull requesta: podaj cały stos od dołu i --base=<gałąź> ręcznie.` };
  }
  out.push(`Stos: ${chainOf(data)}`);
  if ((data.ok || []).length) out.push(`Na miejscu: ${data.ok.map(pairOf).join('; ')}`);
  if ((data.broken || []).length) out.push(`Do przeniesienia: ${data.broken.map(pairOf).join('; ')}`);
  const rest = (data.errors || []).filter((e) => !failed.includes(e));
  if (failed.length) out.push('Preflight (przy --dry-run tylko informacja):', ...failed.map((e) => `- ${e}`));
  if (rest.length) out.push('Błędy:', ...rest.map((e) => `- ${e}`));
  if ((data.warnings || []).length) out.push('Ostrzeżenia:', ...data.warnings.map((w) => `- ${w}`));
  if (run.dryRun) out.push('--dry-run: na tym koniec, nic nie zostało ruszone.');
  return { stop: run.dryRun || rest.length > 0, text: out.join('\n') };
}

function plan(args, { run: call = runScript } = {}) {
  const project = path.resolve(args.project);
  const parsed = parseRaw(args.raw);
  if (!parsed.stack && !parsed.resume) return { text: 'Skill potrzebuje gałęzi stosu, np. `/doh:restack DPXN-1-part-2` (reszta stosu jest czytana z GitHuba).', next: 'stop' };
  const kept = parsed.resume ? readRun(project) : null;
  // `--resume` with no stack of its own continues the run that stopped.
  const run = { ...(kept || {}), ...parsed, stack: parsed.stack || (kept && kept.stack) || '', base: parsed.base || (kept && kept.base) || '', language: args.language, planned: false, parts: (kept && kept.parts) || {}, climbs: (kept && kept.climbs) || 0 };
  if (parsed.resume) {
    if (!run.stack) return { text: 'Nie ma przebiegu do wznowienia: podaj gałąź stosu.', next: 'stop' };
    writeRun(project, run);
    return { text: `Wznawiam wspinaczkę stosu ${run.stack}.`, next: 'climb' };
  }
  const data = call('restack.cjs', ['--action=plan', ...stackFlags(project, run), `--push=${run.dryRun ? 'no' : run.push}`, `--gate=${run.dryRun ? 'no' : run.gate}`, '--preflight=yes']);
  const said = planText(data, run);
  if (!said.stop) Object.assign(run, { planned: true, stack: (data.stack || []).join(';') || run.stack, base: data.base || run.base, prs: data.prs || {} });
  writeRun(project, run);
  return { text: said.text, next: said.stop ? 'stop' : 'climb' };
}

const stopText = {
  'gate-red': (p) => [`${p.branch}: gate czerwony po przeniesieniu - worktree zostaje: ${p.worktree || '-'}`, ...(p.redSteps || []).map((s) => `- ${s.label}: ${s.errorsPath || 'brak pliku błędów'}`)],
  'gate-timeout': (p) => [`${p.branch}: gate przekroczył limit czasu dwa razy - ruch nie jest ani potwierdzony, ani czerwony; część wróciła na miejsce, worktree usunięty. \`/doh:restack --resume\` przeniesie ją ponownie.`, ...(p.timedOutSteps || []).map((s) => `- ${s.label}: ${s.logPath || 'brak logu'}`)],
  'push-rejected': (p) => [`${p.branch}: push odrzucony - ktoś wypchnął tę gałąź w trakcie wspinaczki. Nic nie wymuszono.`],
  error: (p) => [`${p.branch}: ${(p.errors || []).join(' ') || 'błąd bez opisu'}`],
};

// SKILL.md Step 3 "Act on the LAST part" and Step 4's prompt: what follows a climb.
function decide(data, run = {}) {
  const top = data.errors || [];
  const parts = data.parts || [];
  const lost = top.find((e) => /node_modules (disappeared|went from)/.test(String(e)));
  if (lost) return { next: 'stop', text: [`node_modules Twojego checkoutu zniknął - uruchom w nim instalację, którą nazywa błąd, a potem \`/doh:restack --resume\`.`, `- ${lost}`].join('\n') };
  if (data.preflight && data.preflight.ok === false) return { next: 'stop', text: ['Preflight nie przeszedł - nic nie zostało ruszone:', ...top.map((e) => `- ${e}`)].join('\n') };
  if (parts.length === 0 && top.length) return { next: 'stop', text: ['Wspinaczka nie ruszyła:', ...top.map((e) => `- ${e}`)].join('\n') };
  const last = parts[parts.length - 1];
  if (!last || ['landed', 'noop'].includes(last.status)) return { next: 'summary', text: `Wspinaczka zakończona: ${parts.length} część(ci) na miejscu.` };
  if (last.status === 'conflict' || (last.status === 'gate-red' && last.mode === 'adapt')) {
    if (!last.agentPrompt) return { next: 'summary', text: [`${last.branch}: brief agenta nie powstał:`, ...((last.agentPromptErrors || []).map((e) => `- ${e}`))].join('\n') };
    const pr = (data.prs && data.prs[last.branch]) || (run.prs && run.prs[last.branch]) || {};
    const what = last.status === 'conflict' ? 'You resolve the conflicts of moving' : 'You adapt after moving';
    return {
      next: 'agent',
      text: last.status === 'conflict'
        ? `${last.branch}: konflikt w ${last.conflictCount || (last.conflictFiles || []).length} pliku(ach) - rozwiązuje go agent.`
        : `${last.branch}: przeniesiona, ale gate czerwony na zmianach części poniżej - dostosowuje ją agent.`,
      agent: {
        subagent_type: 'doh:pipeline-worker', fallback: 'general-purpose', run_in_background: true, description: `restack ${last.branch}`,
        prompt: `Your complete instructions are in the file ${slash(last.agentPrompt)}. Read it in full with the Read tool before doing anything else, then follow it exactly. It is already resolved: every path, branch and setting it names is final. ${what} branch ${last.branch}${pr.number ? ` (pull request #${pr.number})` : ''} onto its landed parent ${last.parent}, bring its gate green, push, and end with the single JSON object it specifies.`,
      },
    };
  }
  return { next: 'summary', text: (stopText[last.status] || stopText.error)(last).join('\n') };
}

// The conflict agent's own account of the part it landed, from its end record.
function agentResult(agentId, { read = (file) => fs.readFileSync(file, 'utf8') } = {}) {
  try {
    const record = JSON.parse(read(require('../../../scripts/agent-done.cjs').donePathOf(agentId)));
    const text = String(record.message || '');
    const at = text.lastIndexOf('{"type"');
    const value = JSON.parse(at >= 0 ? text.slice(at) : text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function climb(args, { run: call = runScript, result = agentResult } = {}) {
  const project = path.resolve(args.project);
  const run = readRun(project);
  if (!run || !run.stack) return { text: 'Brak przebiegu: najpierw `--action=plan`.', next: 'stop' };
  const stopped = Object.values(run.parts || {}).find((p) => p.handedToAgent);
  if (stopped && args.agent) {
    const said = result(args.agent);
    if (said) Object.assign(stopped, { agent: { type: said.type, resolvedFiles: said.resolvedFiles || [], commit: said.commit || null } });
  }
  const resume = run.climbs > 0 || run.resume;
  const data = call('restack.cjs', [
    '--action=stack', ...stackFlags(project, run), `--onto-base=${run.ontoBase}`, `--checks-dir=${checksDirOf(project)}`, `--push=${run.push}`, `--gate=${run.gate}`,
    `--language=${run.language || 'Polish'}`, `--preflight=${run.planned || resume ? 'no' : 'yes'}`,
    ...(resume ? ['--resume=yes'] : run.start ? [`--start=${run.start}`, `--parent-old-tip=${run.parentOldTip}`] : []),
  ]);
  const verdict = decide(data, run);
  run.climbs = (run.climbs || 0) + 1;
  run.prs = { ...(run.prs || {}), ...(data.prs || {}) };
  if ((data.stack || []).length) run.order = data.stack;
  if (data.resumedAfter && run.parts[data.resumedAfter]) Object.assign(run.parts[data.resumedAfter], { status: 'landed', byAgent: true, handedToAgent: false, pushed: true });
  for (const part of data.parts || []) run.parts[part.branch] = { ...(run.parts[part.branch] || {}), ...part, handedToAgent: verdict.next === 'agent' && part === data.parts[data.parts.length - 1] };
  run.waiting = data.waiting || [];
  run.warnings = [...new Set([...(run.warnings || []), ...(data.warnings || [])])];
  run.topErrors = data.errors || [];
  writeRun(project, run);
  return { ...verdict };
}

const gateText = { green: 'zielony', 'green-no-tests': 'polecenia przeszły, ale żaden test jednostkowy się nie uruchomił', red: 'czerwony', timeout: 'limit czasu', skipped: 'pominięty' };

function howMoved(part) {
  if (part.status === 'noop') return `bez ruchu${part.reason ? ` (${part.reason})` : ''}`;
  if (part.byAgent) return `konflikt rozwiązany przez agenta${part.agent && part.agent.resolvedFiles.length ? `: ${part.agent.resolvedFiles.join(', ')}` : ''}`;
  const bits = [];
  if (part.squashed) bits.push(`z rodzica po squash-merge (pominięto ${(part.squashed.commits || []).length || part.squashed.commits || '?'} commit(ów))`);
  if ((part.autoResolved || []).length) bits.push(`konflikty scalone przez skrypt: ${part.autoResolved.join(', ')}`);
  return bits.length ? `przeniesiona ${bits.join('; ')}` : part.rebased ? 'przeniesiona bez konfliktu' : 'na miejscu';
}

function ciLines(ci) {
  const rows = Array.isArray(ci) ? ci : (ci && (ci.branches || ci.results)) || [];
  if (!rows.length) return ['CI: brak odpowiedzi.'];
  return rows.flatMap((row) => {
    const state = { success: 'zielone', failure: 'czerwone', pending: 'nadal trwa', none: 'brak sprawdzeń' }[row.state] || row.state || '?';
    return [`- ${row.branch}: CI ${state}`, ...((row.failed || []).slice(0, 3).flatMap((f) => [`  - ${f.name || 'check'}: ${f.url || ''}`.trimEnd(), ...((f.lines || []).slice(0, 4).map((l) => `    ${l}`))]))];
  });
}

// SKILL.md Step 5: one summary, from what the climbs left.
function summaryText(run, { verify = null, ci = undefined } = {}) {
  const order = run.order || String(run.stack || '').split(';').filter(Boolean);
  const out = [`## restack - ${chainOf({ base: run.base, stack: order, prs: run.prs })}`];
  if (run.gate === 'no') out.push('--no-gate: nic nie zostało zbudowane ani przetestowane.');
  const notLanded = [];
  for (const branch of order) {
    const part = (run.parts || {})[branch];
    if (!part) continue;
    const landed = ['landed', 'noop'].includes(part.status);
    if (!landed) notLanded.push(part);
    const gate = part.gate ? `, gate: ${gateText[part.gate] || part.gate}` : '';
    out.push(`- ${branch}${run.prs && run.prs[branch] && run.prs[branch].number ? ` (#${run.prs[branch].number})` : ''}: ${short(part.oldTip)} → ${short(part.commit)}, ${landed ? howMoved(part) : `NIE wylądowała (${part.status})`}${gate}, ${part.pushed ? 'wypchnięta' : 'nie wypchnięta'}`);
  }
  for (const part of notLanded) out.push(...(part.handedToAgent ? [`${part.branch}: u agenta konfliktów - worktree: ${part.worktree || '-'}`] : (stopText[part.status] || stopText.error)(part)));
  if ((run.waiting || []).length) out.push(`Czekają, nieruszone: ${run.waiting.map((w) => w.branch || w).join(', ')}`);
  if (verify && (verify.broken || []).length) out.push('Pary nadal nie na sobie:', ...verify.broken.map((pair) => `- ${pairOf(pair)}${pair.command ? `: ${pair.command}` : ''}`));
  const warnings = [...new Set([...(run.warnings || []), ...order.flatMap((b) => ((run.parts || {})[b] || {}).warnings || [])])];
  const moved = warnings.filter((w) => /doh-fixpr\//.test(w));
  if (moved.length) out.push('Gałęzie, które masz u siebie wybrane, przeniesiono na `doh-fixpr/<gałąź>` - w tym checkoucie: `git pull --rebase`.');
  if (warnings.length) out.push('Ostrzeżenia:', ...warnings.map((w) => `- ${w}`));
  if ((run.topErrors || []).length) out.push('Błędy:', ...run.topErrors.map((e) => `- ${e}`));
  if (ci === null) out.push('CI sprawdzane w tle - wynik po jego zakończeniu.');
  else if (ci !== undefined) out.push(...ciLines(ci));
  return out.join('\n');
}

function summary(args, { run: call = runScript } = {}) {
  const project = path.resolve(args.project);
  const run = readRun(project);
  if (!run) return { text: 'Brak przebiegu do podsumowania.', next: 'stop' };
  const ciOut = path.join(checksDirOf(project), 'ci-status.json');
  if (args.only === 'ci') {
    let ci = null;
    try {
      ci = JSON.parse(fs.readFileSync(ciOut, 'utf8'));
    } catch {}
    return { text: ['## restack - CI', ...ciLines(ci)].join('\n'), next: 'stop' };
  }
  const order = run.order || String(run.stack || '').split(';').filter(Boolean);
  const pushed = order.filter((b) => (run.parts || {})[b] && run.parts[b].pushed && run.parts[b].status === 'landed');
  const verify = call('restack.cjs', ['--action=plan', ...stackFlags(project, run), '--preflight=no']);
  const asksCi = run.push === 'yes' && pushed.length > 0;
  const text = summaryText(run, { verify, ci: asksCi ? null : undefined });
  const file = path.join(checksDirOf(project), 'restack-summary.md');
  fs.writeFileSync(file, `${text}\n`);
  return {
    text, next: 'stop', summaryFile: slash(file),
    ...(asksCi ? { ci: `node "${slash(path.join(fixPr, 'ci-status.cjs'))}" --project="${slash(project)}" --branches="${pushed.join(';')}" --timeout-min=15 --out="${slash(ciOut)}"` } : {}),
  };
}

function print(out) {
  const lines = [out.text || ''];
  if (out.agent) lines.push(`AGENT ${JSON.stringify(out.agent)}`);
  if (out.ci) lines.push(`CI ${out.ci}`);
  if (out.summaryFile) lines.push(`SUMMARY_FILE ${out.summaryFile}`);
  lines.push(`NEXT ${out.next}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    print(args.action === 'plan' ? plan(args) : args.action === 'climb' ? climb(args) : summary(args));
  } catch (err) {
    print({ text: String((err && err.message) || err), next: 'stop' });
    process.exit(1);
  }
}

module.exports = { parseArgs, parseRaw, planText, plan, decide, climb, summaryText, summary, runFileOf, agentResult };

if (require.main === module) main();
