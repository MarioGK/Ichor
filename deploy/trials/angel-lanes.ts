/** Several Angels on one review, a repair that begins while they still look, and a fresh Angel for what changed. */
import type { Kept } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { flashBeta } from "../trial-flash-beta.ts"
import { need } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"
import { defaultModels, finishFakeThread, scenario, type ScenarioContext, setPause } from "../trial-kit.ts"

const { laneLimit } = await import("../../src/engine/review-lanes.ts")
const files = ["one.txt", "two.txt", "three.txt"]
/** The wishes that this Angel was told to answer for. */
const askedOf = (t: Turn) => {
  const own = /give "asked" only for wish(?:es)? ([\d, ]+)/.exec(t.message)?.[1]
  return own ? own.match(/\d+/g)!.map(Number) : [1, 2, 3]
}
/** Answers when something else has happened. If that waits for this answer, the trial ends without a delivery. */
function once(t: Turn, ready: () => unknown, answer: () => string) {
  const look = setInterval(() => { if (ready()) { clearInterval(look); finishFakeThread(t.thread, answer()) } }, 100)
  return { status: "running" as const, text: "" }
}
/** Answers after a while, as an agent that works. */
function later(t: Turn, ms: number, answer: () => string) {
  setTimeout(() => finishFakeThread(t.thread, answer()), ms)
  return { status: "running" as const, text: "" }
}
const rows = (t: Turn, ns: number[]) => ns.map(of => {
  const text = t.git("show", `HEAD:${files[of - 1]}`).trim()
  return { of, there: text === "good", saw: `${files[of - 1]} reads "${text}" on its only line.`, proof: [] }
})
const verdict = (t: Turn, ns = askedOf(t)) => {
  const asked = rows(t, ns), open = /^#(\d+): /gm
  return json({ passed: asked.every(r => r.there), evidence: ["Read the files of the version under review."], asked, findings: [], gone: [...t.message.matchAll(open)].map(m => Number(m[1])) })
}

async function quest(c: ScenarioContext, model: string, bad: string[]) {
  const p = c.project({ models: { ...defaultModels, judge: model } })
  if (model === FLASH_ANGEL) await flashBeta(p.id)
  const begun: { t: Turn; at: number; role: string }[] = []
  const log = (role: string, t: Turn) => { begun.push({ t, role, at: performance.now() }) }
  const common = {
    leader: json({ summary: "Three files.", tasks: files.map((f, i) => ({ n: i + 1, title: `Write ${f}`, role: "builder", brief: `Write ${f}`, files: [f], after: [] })) }),
    builder: (t: Turn) => {
      const f = files.find(x => t.title.includes(x))!
      t.write(f, bad.includes(f) ? "bad\n" : "good\n")
      t.ship(`Write ${f}`)
      return json({ done: true, summary: `Wrote ${f}.` })
    },
  }
  const post = () => c.post(p, { title: "Three files", goal: "one.txt reads good.", words: ["two.txt reads good.", "three.txt reads good."] })
  return { p, begun, log, common, post }
}

await scenario("Angel lanes begin a repair while the others look, add what they find, and a fresh Angel signs", async c => {
  setPause(150, 40)
  const x = await quest(c, FLASH_ANGEL, ["two.txt", "three.txt"])
  let repairAt = 0, lateDone = 0, repairing = 0
  c.agent(byRole({
    ...x.common,
    repair: t => {
      x.log("repair", t)
      repairAt ||= performance.now()
      repairing++
      const f = files.find(n => new RegExp(`${n} reads "bad"`).test(t.message))!
      // The first repair is at work until the second one, for what the third Angel saw, has begun beside it.
      return once(t, () => repairing > 1, () => { t.write(f, "good\n"); t.ship(`Repair ${f}`); return json({ done: true, summary: `Repaired ${f}.` }) })
    },
    judge: t => {
      x.log("judge", t)
      const mine = askedOf(t)
      if (t.message.includes("An earlier Angel reviewed commit")) return verdict(t)
      if (mine.includes(2)) return later(t, 500, () => verdict(t, mine))
      if (mine.includes(3)) return once(t, () => repairAt, () => { lateDone = performance.now(); return verdict(t, mine) })
      return { status: "running" as const, text: "" } // The Angel of the quest is still at its own wish.
    },
  }))
  const q = x.post()
  const done = await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", 90_000) as Kept
  const first = x.begun.filter(b => b.role === "judge" && !b.t.message.includes("An earlier Angel reviewed commit"))
  const last = x.begun.filter(b => b.role === "judge" && b.t.message.includes("An earlier Angel reviewed commit"))
  const repairs = c.tasks(q.id).filter(t => t.role === "repair")
  need(done.state === "delivered" && done.round === 2, `Expected delivery in round 2: ${done.state} ${done.round} ${done.why}`)
  need(first.length === 3 && new Set(first.map(b => b.t.thread)).size === 3, `Three Angels should share the review, got ${first.length}`)
  need(first.flatMap(b => askedOf(b.t)).sort().join() === "1,2,3", "A wish was left out or given twice")
  need(repairAt && lateDone && repairAt < lateDone, "The repair waited for the slower Angel")
  need(repairs.length === 2 && new Set(repairs.map(t => t.run?.thread)).size === 2, `Each fault needs its own worker: ${repairs.map(t => t.title)}`)
  need(last.length >= 1 && last.every(b => !first.some(f => f.t.thread === b.t.thread)) && last.some(b => b.t.thread === done.judge?.thread), "The changed work was not signed by a fresh Angel")
  need(files.every(f => c.mainFile(x.p, f) === "good\n") && done.findings?.every(f => !f.open), "A fault was delivered")
  need(done.lanes?.every(l => l.run.ended), "A parallel Angel was left behind")
})

await scenario("Angel lanes give the share of a silent Angel to another one and never pass it", async c => {
  setPause(150, 40)
  const x = await quest(c, FLASH_ANGEL, [])
  let silent = ""
  c.agent(byRole({
    ...x.common,
    judge: t => {
      x.log("judge", t)
      if (!silent && t.message.includes("You are one of several") && askedOf(t).includes(3)) silent = t.thread
      return t.thread === silent ? "I looked at it." : verdict(t)
    },
  }))
  const q = x.post()
  const done = await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", 60_000) as Kept
  const end = x.begun.findLast(b => b.t.thread === done.judge?.thread)!
  need(done.state === "delivered" && done.round === 1, `Not delivered in its round: ${done.state} ${done.round} ${done.why}`)
  need(silent && end.t.thread !== silent && end.t.message.includes("already checked a part of this same commit") && end.t.message.includes("Check in full: wish 3."), "The open wish was not named to the next Angel")
  need(new Set(x.begun.map(b => b.t.thread)).size === 4, "The rest was divided again")
})

await scenario("Angel lanes work with a reviewer other than Flash", async c => {
  setPause(150, 40)
  const x = await quest(c, defaultModels.judge, ["three.txt"])
  c.agent(byRole({
    ...x.common,
    repair: t => { t.write("three.txt", "good\n"); t.ship("Repair"); return json({ done: true, summary: "Repaired." }) },
    judge: t => { x.log("judge", t); return verdict(t) },
  }))
  const q = x.post()
  const done = await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", 60_000) as Kept
  need(done.state === "delivered" && done.round === 2 && c.mainFile(x.p, "three.txt") === "good\n", `Not repaired: ${done.state} ${done.round} ${done.why}`)
  need(x.begun.filter(b => b.t.message.includes("You are one of several")).length >= 1, "The review was not shared")
})

// The time of an Angel is made up: six seconds for each wish. It measures how the engine lays work side by side, not how fast a model is.
async function benchmark(c: ScenarioContext, most: number) {
  setPause(150, 40)
  laneLimit.most = most
  const x = await quest(c, FLASH_ANGEL, []), each = 6_000
  c.agent(byRole({ ...x.common, judge: t => { x.log("judge", t); return later(t, each * askedOf(t).length, () => verdict(t)) } }))
  const q = x.post()
  const done = await c.waitFor(q.id, v => v.state === "delivered" || v.state === "stuck", 90_000) as Kept
  need(done.state === "delivered" && done.passed && x.begun.length === most, `Not delivered by ${most}: ${x.begun.length} ${done.why}`)
  const passed = done.events!.findLast(e => e.what === "passed")!.at
  console.log("LANES", JSON.stringify({ most, angels: x.begun.length, reviewMs: Math.round(passed - (performance.timeOrigin + x.begun[0]!.at)) }))
}

await scenario("Angel lanes benchmark with one Angel", c => benchmark(c, 1))
await scenario("Angel lanes benchmark with three Angels", c => benchmark(c, 3))
