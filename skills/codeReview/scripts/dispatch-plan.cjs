#!/usr/bin/env node
'use strict';

// What a conversation without the Workflow tool dispatches next (SKILL.md Step 3, way 2): the
// windows of every target, each target's open items and cross-file pass after its own windows -
// as ready Agent calls, read from the context file and from what is on disk.
//
// Until 0.39 the conversation did this by hand: it Read the context file for the list of windows
// (60-75 kB that then stayed in its context), counted the walkers still running, built each call
// from six fields, added the effort line of references/effort-lines.md where its Agent tool takes
// no `effort`, and decided from each reply what came next. A review step of implementNewFeature
// dispatches this way every time (a sub-agent has no Workflow tool), with the largest contexts of
// a run.
//
// Usage: node dispatch-plan.cjs --context=<contextPath> [--effort-param=no] [--stopped=<key> ...]
//   --effort-param=no   the Agent tool here takes no `effort`: the calls carry the effort line in
//                       their prompt instead
//   --stopped=<key>     the agent of that call (the key opens its `description`) ended without
//                       its DONE line: its work is the conversation's now (`walkYourself`)
// Prints one JSON object (FIXED IDENTIFIERS):
//   state         "dispatch" (send `spawn`, then run `wait`) | "wait" (run `wait`) |
//                 "yourself" (do `walkYourself`, then ask again) | "assemble" (run `assemble`)
//   spawn         Agent calls for ONE message: { key, subagent_type, description, prompt,
//                 run_in_background, model?, effort? } - leave out what a call does not name
//   wait          the wait-part.cjs command for everything still running, or null
//   walkYourself  [{ key, branch, window?, files?, brief?, cross?, crossBundlePath? }]
//   here          targets this conversation walks itself (no windows): [{ branch, start }]
//   assemble      the run's one assembly command
// What was handed out is kept next to the context (`.dispatch.json`), so a call after a compaction
// hands nothing out twice.

const fs = require('node:fs');
const path = require('node:path');

const bundle = require('./review-bundle.cjs');

const effortLines = {
  medium: 'Effort: medium — think before each non-trivial decision.',
  high: 'Effort: high — think hard before each non-trivial decision.',
  xhigh: 'Effort: max — ultrathink before each non-trivial decision.',
  max: 'Effort: max — ultrathink before each non-trivial decision.',
};

function parseArgs(argv) {
  const args = { context: '', effortParam: true, stopped: [] };
  for (const arg of argv) {
    const m = arg.match(/^--([a-z][a-z-]*)=(.*)$/s);
    if (!m) throw new Error(`Unknown argument ${arg} (expected --context=<contextPath> [--effort-param=no] [--stopped=<key>])`);
    if (m[1] === 'context') args.context = m[2];
    else if (m[1] === 'effort-param') args.effortParam = m[2] !== 'no';
    else if (m[1] === 'stopped') args.stopped.push(...m[2].split(',').map((s) => s.trim()).filter(Boolean));
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!args.context) throw new Error('--context=<contextPath> is required');
  return args;
}

const slash = (p) => String(p).replace(/\\/g, '/');

function openItems(context, target) {
  try {
    const n = (target.files || []).length;
    return require('./check-part.cjs').gapsOf(context, target, (k) => {
      try {
        return fs.readFileSync(bundle.partPathOf(target.reportPath, k, n), 'utf8');
      } catch {
        return null;
      }
    }).length > 0;
  } catch {
    return false;
  }
}

function plan(options, { exists = fs.existsSync, gaps = openItems, now = () => new Date().toISOString() } = {}) {
  const contextPath = path.resolve(options.context);
  const context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  const stateFile = path.join(path.dirname(contextPath), '.dispatch.json');
  let state = { context: contextPath, handed: {}, stopped: [] };
  try {
    const kept = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    // Another run's context in the same cache folder starts from nothing.
    if (kept && kept.context === contextPath && kept.reportPath === ((context.targets || [])[0] || {}).reportPath) state = kept;
  } catch {
    // first call
  }
  state.reportPath = ((context.targets || [])[0] || {}).reportPath;
  state.stopped = [...new Set([...(state.stopped || []), ...options.stopped])];
  const stopped = new Set(state.stopped);
  const cross = context.cross || {};
  const call = (key, type, description, prompt, setting, background) => {
    const effort = setting.effort || '';
    const line = !options.effortParam && effortLines[effort] ? `\n${effortLines[effort]}` : '';
    return {
      key, subagent_type: type, description: `${key} ${description}`, prompt: `${prompt}${line}`, run_in_background: background,
      ...(setting.model ? { model: setting.model } : {}), ...(effort && options.effortParam ? { effort } : {}),
    };
  };
  const spawn = [];
  const waits = [];
  const walkYourself = [];
  const here = [];
  let open = 0;
  let running = 0;
  const targets = context.targets || [];
  const lanes = Math.max(1, ...targets.map((t) => Number(t.parallel) || 1));
  const pending = [];
  targets.forEach((target, t) => {
    const n = (target.files || []).length;
    const windows = target.windows || [];
    const crossPart = n > 0 ? bundle.partPathOf(target.reportPath, n + 1, n) : bundle.partPathOf(target.reportPath, 1, n);
    if (exists(crossPart)) return;
    open++;
    if (windows.length === 0) {
      here.push({ branch: target.branch, start: target.start || [] });
      return;
    }
    let left = 0;
    windows.forEach((w, k) => {
      const key = `${t + 1}:w${k + 1}`;
      if (exists(w.lastPart)) return;
      left++;
      if (stopped.has(key)) walkYourself.push({ key, branch: target.branch, window: k + 1, files: `${w.files[0]}-${w.files[1]}`, brief: slash(w.brief) });
      else if (state.handed[key]) { running++; waits.push(w.lastPart); } else pending.push({ key, target, w, k, total: windows.length });
    });
    if (left > 0) return;
    const gapsKey = `${t + 1}:gaps`;
    const crossKey = `${t + 1}:cross`;
    if (stopped.has(crossKey)) {
      walkYourself.push({ key: crossKey, branch: target.branch, cross: true, crossBundlePath: slash(target.crossBundlePath || '') });
    } else if (state.handed[crossKey]) {
      running++;
      waits.push(crossPart);
    } else if (target.gapsBriefPath && !state.handed[gapsKey] && gaps(context, target)) {
      // Light work, and the pass waits for it: in the foreground, its reply needs nothing.
      state.handed[gapsKey] = now();
      spawn.push(call(gapsKey, 'doh:codereview-walker', 'open items', `Read ${slash(target.gapsBriefPath)} and follow it.`, { model: 'sonnet', effort: 'medium' }, false));
    } else if (target.crossBriefPath) {
      state.handed[crossKey] = now();
      running++;
      waits.push(crossPart);
      spawn.push(call(crossKey, 'doh:codereview-cross', 'cross-file', `Read ${slash(target.crossBriefPath)} and follow it.`, cross, true));
    } else {
      walkYourself.push({ key: crossKey, branch: target.branch, cross: true, crossBundlePath: slash(target.crossBundlePath || '') });
    }
  });
  for (const p of pending) {
    if (running >= lanes) break;
    state.handed[p.key] = now();
    running++;
    waits.push(p.w.lastPart);
    const first = (p.w.first || []).map((r) => `- ${slash(r)}`).join('\n');
    spawn.push(call(p.key, 'doh:codereview-walker', `window ${p.k + 1}/${p.total}`, `Read ${slash(p.w.brief)} and follow it.${first ? ` In the same message Read its first batch too:\n${first}` : ''}`, p.w, true));
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const skillDir = slash(path.join(__dirname, '..'));
  const wait = waits.length ? `node "${skillDir}/scripts/wait-part.cjs" ${waits.map((p) => `--path="${slash(p)}"`).join(' ')}` : null;
  const assemble = (context.commands && context.commands.assembleAll) || null;
  return {
    state: spawn.length ? 'dispatch' : wait ? 'wait' : walkYourself.length || here.length ? 'yourself' : 'assemble',
    spawn, wait, walkYourself, here,
    ...(open === 0 || (!spawn.length && !wait && !walkYourself.length && !here.length) ? { assemble } : {}),
  };
}

function main() {
  let out;
  try {
    out = plan(parseArgs(process.argv.slice(2)));
  } catch (err) {
    out = { state: 'error', errors: [String((err && err.message) || err)] };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exit(out.state === 'error' ? 1 : 0);
}

module.exports = { parseArgs, plan, effortLines };

if (require.main === module) main();
