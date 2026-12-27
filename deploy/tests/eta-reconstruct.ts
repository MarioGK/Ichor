import assert from "node:assert/strict"
import { buildForecast, ETA_STEP_MS } from "../../src/eta.ts"
import { eta } from "../../src/status/eta.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"

assert.ok(await Bun.file(new URL("../eta-reconstruct.ts", import.meta.url)).exists(), "The audit must support first ETA reconstruction")
const { reconstruct } = await import("../eta-reconstruct.ts")

const minute = 60_000
const at = 1_800_000_000_000 + ETA_STEP_MS - 1

function posted(n: number, start: number, ...events: Happened[]): Quest {
  return {
    id: "q" + n, n, project: "p", title: "", goal: "", at: start, state: "posted", round: 1,
    events: [{ what: "posted", at: start }, ...events],
  }
}

// Identical working durations keep the expected quantiles exact.
function history(minutes: number): Quest[] {
  return Array.from({ length: 5 }, (_, i) => {
    const ended = at - (5 - i) * 120 * minute
    const start = ended - minutes * minute
    return {
      ...posted(i + 1, start,
        { what: "leader", at: start },
        { what: "planned", at: start + 3 * minute },
        { what: "judge", at: ended - 4 * minute },
        { what: "passed", at: ended - minute },
        { what: "pushing", at: ended - minute },
        { what: "delivered", at: ended }),
      state: "delivered", ended,
    }
  })
}

const q = posted(10, at)
// The estimator adds one minute to the upper bound for a zero-width range.
for (const [raw, midMin, highMin] of [
  [19, 19, 20], [20, 20, 20], [22, 20, 25], [23, 25, 25], [58, 60, 60], [67, 65, 70],
] as const) {
  const prior = history(raw)
  assert.deepEqual(reconstruct(q, prior, [], at), {
    kind: "reconstructed", at, condition: "none", target: "unknown", midMin, highMin,
  })
}

const prior = history(23)
const four = prior.slice(0, 4)
assert.equal(reconstruct(q, four, [], at), undefined)
assert.equal(reconstruct(q, [...four, { ...prior[4]!, project: "other" }], [], at), undefined)
assert.equal(reconstruct({ ...q, events: [] }, prior, [], at), undefined)
assert.equal(reconstruct({ ...q, small: true }, prior, [], at), undefined)
assert.equal(reconstruct(q, prior, [], at - 1), undefined)

// The fifth result arrives between events, one millisecond before a clock tick.
const fifth = prior[4]!.ended!
const early = posted(11, fifth - 39_000)
assert.equal(reconstruct(early, prior, [], fifth - 1), undefined)
const first = reconstruct(early, prior, [], at)
assert.equal(first?.at, fifth)
assert.equal(first?.midMin, 25) // 9 seconds elapsed on the shared clock, 39 on the wall clock.
const status = eta(early, [], { forecast: buildForecast(prior, [], "p") }, { now: fifth })
assert.equal(status?.text, `Done in about ${first?.midMin} min, at most ${first?.highMin} min`)

const late = at + 30 * minute
const promoted = posted(10, at, { what: "large", at: late })
assert.equal(reconstruct(promoted, prior, [], late)?.at, late)
const future: Quest = {
  ...q, state: "delivered", ended: late, round: 4, anyway: true, after: [99], behind: [99],
  plan: { summary: "", tests: [], risks: [], assumed: [], hard: 5 }, files: ["later"],
  events: [{ what: "delivered", at: late }, ...q.events!, { what: "planned", at: at + minute }],
}
const task: Task = { id: "t", quest: q.id, n: 1, title: "", brief: "", after: [], state: "done", tries: 3 }
assert.deepEqual(reconstruct(future, [...prior, future], [task], late), reconstruct(q, prior, [], at))

const plan = posted(10, at, { what: "planned", at })
const go = reconstruct(plan, prior, [], at)
assert.equal(go?.condition, "go")
assert.ok(go?.midMin)
assert.equal(go.highMin, undefined)
assert.deepEqual(reconstruct({ ...future, events: [...plan.events!, { what: "go", at: late }], ready: late },
  prior, [task], late), go)
const working = { ...plan, ready: at }
assert.equal(reconstruct(working, prior, [], at)?.condition, "none")
assert.deepEqual(reconstruct({ ...working, plan: future.plan, files: future.files }, prior, [task], at),
  reconstruct(working, prior, [], at))

for (const event of [{ what: "passed", at }, { what: "waits", cause: "owner", at }] as const) {
  const conditional = reconstruct(posted(10, at, event), prior, [], at)
  assert.equal(conditional?.condition, "decision")
  assert.ok(conditional?.midMin)
  assert.equal(conditional.highMin, undefined)
}
const review = reconstruct(posted(10, at, { what: "judge", at }), prior, [], at)
assert.ok(review?.highMin)
assert.equal(review.midMin, undefined)

const waiting = posted(10, at, { what: "waits", cause: "quest", why: "Comes after quest 9.", at })
assert.equal(reconstruct(waiting, prior, [], at), undefined)
const blocker = posted(9, at)
const blocked = reconstruct(waiting, [...prior, blocker], [], at)
assert.equal(blocked?.midMin, 45)
assert.equal(blocked?.highMin, 50)
assert.deepEqual(reconstruct(waiting, [...prior, { ...blocker, state: "delivered", ended: late,
  events: [...blocker.events!, { what: "delivered", at: late }] }], [], late), blocked)
const resumed = at + minute
assert.equal(reconstruct({ ...waiting, events: [...waiting.events!, { what: "on", at: resumed }] },
  prior, [], late)?.at, resumed)

console.log("First ETA reconstruction passed")
