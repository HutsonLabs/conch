export const meta = {
  name: 'land-issues',
  description: 'Land a Spaces milestone: one agent per issue, in its own workspace, 4 at a time, dependency-ordered, each landed with kit land',
  whenToUse: 'When the user asks to land, implement or work through the open issues of a milestone. Get the args from `kit issues land --milestone M`.',
  phases: [{ title: 'Land', detail: 'scripts/context, implement, scripts/gate, kit land' }],
}
// args (print them with `kit issues land --milestone M`):
//   packed     "key|number|dep,dep" per line; deps are keys of other issues in the batch
//   maxLand    optional: stop launching once this many have landed in this run
//   extraRules optional: repo-specific rules appended to every prompt
//   resume     optional: {key: branch} from an earlier run's `resume`; those issues start from the branch
//   hints      optional: {key: note} for an issue's first attempt
const MAX = 4
const issues = (args.packed || '').trim().split('\n').filter(Boolean).map(l => {
  const [key, num, deps] = l.split('|')
  return { key, num: Number(num), deps: deps ? deps.split(',').filter(Boolean) : [] }
})
const inBatch = new Set(issues.map(i => i.key))
const done = new Set()
const failed = new Set()
const started = new Set()
const running = new Map()
const results = []
const resume = { ...(args.resume || {}) }
const freeSlots = Array.from({ length: MAX }, (_, n) => n)
const MAX_LAND = args.maxLand || Infinity
let landed = 0
let halted = null
// A dependency outside the batch was closed (kit issues land leaves out issues blocked by open ones).
const depDone = d => !inBatch.has(d) || done.has(d)

const SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['landed', 'partial', 'failed'] },
    land: {
      type: 'object',
      description: 'the JSON line kit land printed, verbatim',
      properties: { sha: { type: 'string' }, closed: { type: 'boolean' }, deferred_counts: { type: 'object' } },
    },
    branch: { type: 'string', description: 'partial: the branch holding the committed work in progress' },
    notes: { type: 'string', description: 'one sentence: why it stopped or failed' },
  },
  required: ['status'],
}

function prompt(i, slot, branch, prior) {
  return [
    `Land issue #${i.num} [${i.key}] of this repo. You are in your own jj workspace; your slot is ${slot} (KIT_SLOT).`,
    branch ? `\nAn earlier attempt committed work in progress to ${branch}. Start from it: \`git reset --hard ${branch}\`, then continue.` : '',
    prior ? `\nThe previous attempt failed: ${prior}` : '',
    `
1. Read the issue: \`KIT_SLOT=${slot} scripts/context ${i.num}\` (no scripts/context: \`kit spaces issue show ${i.num}\`).
2. Implement it, with the tests it asks for. This issue only.
3. Run \`KIT_SLOT=${slot} scripts/gate --affected --fix\` until it exits 0 (skip if the repo has no scripts/gate).
4. Commit as "${i.key}: <what>".
5. Run \`kit land ${i.num} --summary "<one line>"\`, adding \`--deferred deferred.json\` if anything is left that you cannot do here: a JSON list of {"kind": "machine"|"after-engine"|"agent"|"human", "what": "...", "command": "..."}. Code follow-ups (tests, refactors, missing features, docs, fixes) are "agent": kit land files each as an open issue in this milestone, depending on this one, and the next run lands it. "machine" is a long run a box can do (fuzz, Miri, another OS); "after-engine" is performance work parked until the engine is complete; "human" is only what needs a person's authority or credentials (signing keys, sign-offs), never code. Return status landed with its JSON line as \`land\`.

If you have to stop before landing (told to stop, out of budget, stuck), commit what you have to your branch first and return status partial with \`branch\` = \`git branch --show-current\`. If the issue cannot be done, return status failed with the reason in notes.`,
    args.extraRules ? `\nRepo rules:\n${args.extraRules}` : '',
  ].join('')
}

// Status comes from kit land's JSON, never from the agent's judgement.
function verdict(r) {
  const l = r && r.land
  if (l && l.sha && l.closed) {
    const deferred = Object.values(l.deferred_counts || {}).reduce((a, b) => a + Number(b || 0), 0)
    return deferred ? 'landed_partial' : 'landed'
  }
  if (r && r.status === 'partial' && r.branch) return 'partial'
  return 'failed'
}

function launch(i, attempt, prior) {
  started.add(i.key)
  const slot = freeSlots.shift()
  const branch = resume[i.key]
  const p = agent(prompt(i, slot, branch, prior), {
    label: `${i.key}${branch ? ' resume' : attempt > 1 ? ' retry' : ''}`, phase: 'Land', schema: SCHEMA, isolation: 'worktree',
  }).then(r => ({ i, r, attempt, slot }), e => ({ i, r: null, attempt, slot, err: String(e) }))
  running.set(i.key, p)
}

function fill() {
  let changed = true
  while (changed && !halted) {
    changed = false
    for (const i of issues) {
      if (started.has(i.key)) continue
      if (i.deps.some(d => failed.has(d))) {
        started.add(i.key); failed.add(i.key); changed = true
        results.push({ key: i.key, num: i.num, status: 'skipped', notes: 'a dependency did not land' })
        continue
      }
      if (running.size >= MAX || landed + running.size >= MAX_LAND) return
      if (i.deps.every(depDone)) { launch(i, 1, (args.hints || {})[i.key]); changed = true }
    }
  }
}

fill()
while (running.size) {
  const { i, r, attempt, err, slot } = await Promise.race([...running.values()])
  running.delete(i.key)
  freeSlots.push(slot)
  if (!r) { // the agent died (usage limit, API error): never retry into the limit; stop launching
    halted = halted || `${i.key}: ${err || 'agent returned no result'}`
    results.push({ key: i.key, num: i.num, status: 'died', notes: err || 'no result' })
    log(`${i.key} died (${err || 'no result'}); halting, no new launches`)
    continue
  }
  const status = verdict(r)
  if (status === 'landed' || status === 'landed_partial') {
    done.add(i.key)
    delete resume[i.key]
    landed++
    results.push({ key: i.key, num: i.num, status, sha: r.land.sha, deferred: r.land.deferred_counts || {}, notes: r.notes || '' })
    log(`${i.key} ${status} ${r.land.sha} (${landed}/${issues.length})`)
  } else if (status === 'partial') {
    resume[i.key] = r.branch
    if (attempt < 2 && !halted) { log(`${i.key} partial on ${r.branch}; resuming from it`); launch(i, 2) }
    else { failed.add(i.key); results.push({ key: i.key, num: i.num, status, branch: r.branch, notes: r.notes || '' }) }
  } else if (attempt < 2 && !halted) {
    log(`${i.key} failed, retrying from main: ${r.notes || ''}`)
    delete resume[i.key]
    launch(i, 2, r.notes || 'no reason given')
  } else {
    failed.add(i.key)
    results.push({ key: i.key, num: i.num, status: 'failed', notes: r.notes || '' })
    log(`${i.key} failed twice: ${r.notes || ''}`)
  }
  fill()
}
const unstarted = issues.filter(i => !started.has(i.key)).map(i => i.key)
if (halted) log(`halted: ${halted}. Rerun \`kit issues land\` later; pass the resume map below as args.resume`)
return { halted, landed, maxLand: args.maxLand || null, results, resume, unstarted }
