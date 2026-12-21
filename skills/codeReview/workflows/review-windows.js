export const meta = {
  name: 'doh-codereview-windows',
  description: 'doh codeReview: walk the windows of every target from one pool of lanes, each target\'s cross-file pass right after its own windows',
  whenToUse: 'Only when the doh:codeReview skill hands over this script with its args.',
  phases: [
    { title: 'Windows', detail: 'one doh:codereview-walker per window of files, several side by side' },
    { title: 'Gaps', detail: 'one light walker per target closes the items left open for a readable outside file' },
    { title: 'Cross-file', detail: 'one fresh doh:codereview-cross per target, once its windows are done' },
  ],
}

// codeReview Step 3 (Windows). Same text on every run, short enough to approve: the run's data is
// `args` (review-context.cjs `workflow.args`, described in skills/codeReview/README.md).
const A = args && typeof args === 'object' ? args : {}
const pad = (n) => String(n).padStart(2, '0')
const last = (r) => String(r || '').trim().split('\n').pop().trim()
const types = { Windows: 'doh:codereview-walker', Gaps: 'doh:codereview-walker', 'Cross-file': 'doh:codereview-cross' }
const spawn = (s, label, phase) => ({ label, phase, agentType: types[phase], ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}) })

const targets = (A.targets || []).map((t) => {
  const dir = String(t.dir || '').replace(/[\\/]+$/, '')
  const at = (p) => (/^([A-Za-z]:)?[\\/]/.test(p) ? p : `${dir}/${p}`)
  const windows = (t.windows || []).map((w, k) => ({
    n: k + 1,
    files: String(w[0]),
    model: w[1] || '',
    effort: w[2] || '',
    after: (w[3] || []).map(String),
    cost: Number((t.costs || [])[k]) || 0,
    first: ((t.firsts || [])[k] || []).map((r) => at(String(r))),
    brief: `${dir}/window${pad(k + 1)}.md`,
  }))
  return { dir, name: `${dir.split('/').slice(-2, -1)[0] || dir}: `, windows, cross: t.cross || {}, gaps: t.gaps || null, results: [], left: windows.length, failed: [], reply: null, gapsReply: null }
})

// The first batch rides with the brief's Read; a walker started again reads the brief alone.
const promptOf = (w, again) => `Read ${w.brief} and follow it.${!again && w.first.length ? ` In the same message Read its first batch too:\n${w.first.map((r) => `- ${r}`).join('\n')}` : ''}`

// A stopped walker is started once more: it skips every part already on disk. One stopped by a
// rate limit halves the lanes first.
let limit = 0
async function walk(t, w) {
  let line = ''
  for (let k = 0; k < 2; k++) {
    try {
      line = last(await agent(promptOf(w, k), spawn(w, `${t.name}window ${w.n}/${t.windows.length}: files ${w.files}${k ? ' (again)' : ''}`, 'Windows')))
    } catch (e) {
      line = `stopped: ${(e && e.message) || e}`
    }
    if (line.startsWith('WINDOW DONE')) return { window: w.n, files: w.files, ok: true, reply: line }
    if (/rate.?limit|\b429\b|overloaded/i.test(line) && limit > 1) log(`rate limit: ${(limit = Math.ceil(limit / 2))} lane(s) from now on`)
  }
  return { window: w.n, files: w.files, ok: false, reply: line || 'no reply' }
}

// A window not done holds its target's cross-file pass back: the conversation walks it.
async function crossOf(t) {
  t.failed = t.windows.filter((w) => !(t.results[w.n - 1] || {}).ok).map((w) => w.n)
  if (t.failed.length) return log(`${t.name}window(s) ${t.failed.join(', ')} not done: the cross-file pass waits for the conversation`)
  if (t.gaps && t.results.some((r) => / GAPS$/.test(r.reply))) t.gapsReply = last(await agent(`Read ${t.dir}/gaps.brief.md and follow it.`, spawn(t.gaps, `${t.name}open items`, 'Gaps')))
  t.reply = last(await agent(`Read ${t.dir}/cross-file.brief.md and follow it.`, spawn(t.cross, `${t.name}cross-file pass`, 'Cross-file')))
}

phase('Windows')
const jobs = targets.flatMap((t, i) => t.windows.map((w) => ({ t, w, key: `${i + 1}:${w.n}`, state: 'pending' })))
const byKey = new Map(jobs.map((j) => [j.key, j]))
const finished = new Set()
const waiting = []
// A window carrying verdicts of an earlier stacked part waits for the windows that walk them.
const ready = (j) => j.w.after.every((key) => finished.has(key) || !byKey.has(key))
const waiters = new Map()
for (const j of jobs) for (const key of j.w.after) if (byKey.has(key)) waiters.set(key, [...(waiters.get(key) || []), j])
// Lanes take the ready window with the most work ahead of it (its walk, then the longer of its
// target's cross-file pass and the windows waiting for it), the costliest on a tie, then the first.
const ahead = new Map()
const aheadOf = (j, path = new Set()) => {
  if (ahead.has(j.key)) return ahead.get(j.key)
  if (path.has(j.key)) return 0
  path.add(j.key)
  const after = Math.max(Number(j.t.cross.cost) || 0, ...(waiters.get(j.key) || []).map((x) => aheadOf(x, path)))
  path.delete(j.key)
  ahead.set(j.key, j.w.cost + after)
  return ahead.get(j.key)
}
const before = (a, b) => aheadOf(a) > aheadOf(b) || (aheadOf(a) === aheadOf(b) && a.w.cost > b.w.cost)
const next = () => jobs.reduce((best, j) => (j.state === 'pending' && ready(j) && (!best || before(j, best)) ? j : best), null)
const lane = async (k) => {
  // The first walker writes the prompt cache the others then read.
  if (k && warm) await warm
  for (;;) {
    if (k >= limit) return
    const j = next()
    if (!j) {
      if (!jobs.some((x) => x.state === 'pending')) return
      await new Promise((resolve) => waiting.push(resolve))
      continue
    }
    j.state = 'running'
    j.t.results[j.w.n - 1] = await walk(j.t, j.w)
    j.state = 'done'
    finished.add(j.key)
    while (waiting.length) waiting.shift()()
    if (--j.t.left === 0) await crossOf(j.t)
  }
}
const lanes = Math.max(1, Math.min(Number(A.lanes) || 1, jobs.length))
limit = lanes
const warm = A.warmMs > 0 && typeof setTimeout === 'function' ? new Promise((r) => setTimeout(r, A.warmMs)) : null
log(`${jobs.length} window(s) of ${targets.length} target(s), ${lanes} at a time`)
await parallel(Array.from({ length: lanes }, (_, k) => () => lane(k)))

// Of the windows only the ones not done: one that ended well is a count.
return {
  targets: targets.map((t) => ({
    dir: t.dir,
    walked: t.results.filter((r) => r && r.ok).length,
    windows: t.results.filter((r) => r && !r.ok).map(({ window, files, reply }) => ({ window, files, reply })),
    failed: t.failed,
    ...(t.gaps ? { gaps: t.gapsReply } : {}),
    cross: t.reply,
  })),
  ...(typeof A.next === 'string' && A.next ? { next: A.next } : {}),
}
