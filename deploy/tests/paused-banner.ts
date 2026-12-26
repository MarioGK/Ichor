import { strictEqual } from "node:assert"
import type { Quest } from "../../src/types.ts"
import { questGlance } from "../../src/web/game/glance.ts"
import { byKey, NOW, project } from "../made-up.ts"

const paused = byKey.paused_working!
const ctx = { tasks: [], project, now: NOW }
const prerequisite = "First finish quest 188."
const followUp = { ...paused, why: `  ${prerequisite}\n` }
strictEqual(questGlance(followUp, ctx).why, prerequisite)

const lines = `${prerequisite}\nThen confirm that every deferred item appears on the follow-up page before resuming.`
strictEqual(questGlance({ ...paused, why: `\n${lines}  ` }, ctx).why, lines)
strictEqual(questGlance({ ...paused, why: "Waiting for feedback." }, ctx).why, "Waiting for feedback.")

const waiting: Quest = {
  ...followUp,
  wants: { tier: "party", model: "spark", models: [{ model: "spark" }] },
}
strictEqual(questGlance(waiting, ctx).why, prerequisite)

const justPaused: Quest = { ...paused, events: [{ at: NOW, what: "paused" }] }
strictEqual(questGlance(justPaused, ctx).why, "Paused until you press Resume.")
const aged = "Paused 30m ago; resumes when you press Resume."
strictEqual(questGlance(paused, ctx).why, aged)
strictEqual(questGlance({ ...paused, why: " \t\n " }, ctx).why, aged)

for (const q of [followUp, paused]) {
  strictEqual(questGlance(q, { ...ctx, guest: true }).why, undefined)
  strictEqual(questGlance(q, { ...ctx, project: { ...project, archived: NOW } }).why, undefined)
}

console.log("paused-banner: saved reasons, prerequisites, Resume guidance and visibility passed")
