import { strict as assert } from "node:assert"
import { needsYou, say } from "../../src/status.ts"
import type { Quest, QuestHelp } from "../../src/types.ts"
import { questGlance } from "../../src/web/game/glance.ts"

const now = 120_000
const ctx = { tasks: [], now }
const quest: Quest = {
  id: "wake",
  project: "local",
  n: 7,
  title: "Read empty files",
  goal: "Open an empty file without an error.",
  state: "stuck",
  round: 1,
  events: [],
  at: 1,
}
const looking: QuestHelp = { state: "looking", n: 2, reasons: [], total: 0 }
const ordinary = "This got stuck and the God is looking into it."
const model = "The God's model reached its limit."
const capacity = "No server has room."
const start = "T3 Code could not start."
const retry = " The God will retry automatically."

function blocked(why: string) {
  return { ...looking, blocked: { n: looking.n, since: 60_000, ticks: 3, why } }
}

function checkLooking(q: Quest, expected: string) {
  const status = say(q, [], { now })
  const glance = questGlance(q, ctx)
  assert.equal(status.now, expected)
  assert.equal(glance.why, expected)
  assert.equal(needsYou(q), false)
  assert.equal(status.needs, false)
  assert.equal(status.act, undefined)
  assert.equal(status.group, "run")
  assert.equal(glance.state, "Looking")
  assert.equal(glance.tone, "run")
  assert.equal(glance.you, undefined)
}

checkLooking({ ...quest, help: looking }, ordinary)
for (const why of [model, capacity, start]) {
  const help = blocked(why)
  const stuck = { ...quest, help }
  const active: Quest = {
    ...quest,
    state: "working",
    help: { ...help, case: { what: "slow", key: "build", step: "build", since: 10, line: "Slow build" } },
  }
  for (const q of [stuck, active]) {
    checkLooking(q, why + retry)
    const guest = say(q, [], { now, guest: true })
    const glance = questGlance(q, { ...ctx, guest: true })
    assert.equal(glance.why, undefined)
    assert.equal(glance.you, undefined)
    assert.equal(JSON.stringify([guest, glance]).includes(why), false)
    assert.equal(JSON.stringify([guest, glance]).includes(retry), false)
  }
  checkLooking({ ...active, help: { ...looking, case: active.help?.case } },
    "This takes long, and the God is looking into it.")
}

const delayed = blocked(model)
checkLooking({ ...quest, help: { ...delayed, n: 3 } }, ordinary)
checkLooking({ ...quest, help: { ...delayed, blocked: undefined } }, ordinary)

const waiting: Quest = { ...quest, help: { ...delayed, state: "waiting", until: now + 900_000 } }
const waitLine = "Waits 15 minutes, then goes on by itself."
assert.equal(say(waiting, [], { now }).now, waitLine)
assert.equal(needsYou(waiting), false)
const waitView = questGlance(waiting, ctx)
assert.equal(waitView.why, waitLine)
assert.equal(waitView.tone, "wait")
assert.equal(waitView.you, undefined)

const question = "Try again or stop?"
const asked: Quest = { ...quest, help: { ...delayed, state: "asked", question } }
assert.equal(needsYou(asked), true)
assert.equal(say(asked).now, question)
assert.equal(say(asked).needs, true)
const askView = questGlance(asked, ctx)
assert.equal(askView.why, question)
assert.equal(askView.you?.text, question)
assert.ok(askView.you?.moves.some(move => move.id === "open" && move.say === "Answer"))
assert.ok(!askView.you?.moves.some(move => move.id === "again"))

console.log("Wake delays, recovery, owner questions and guest views passed.")
