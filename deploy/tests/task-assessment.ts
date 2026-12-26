import assert from "node:assert/strict"
import { assessTask, assessmentOf, formatAssessment } from "../../src/task-assessment.ts"
import { forbiddenSmall } from "../../src/small.ts"

const task = { title: "Anything", brief: "任意の説明" }
const low = { hard: 2, risk: "low" as const, riskWhy: "Only copy changes." }
assert.deepEqual(assessmentOf(low), low)
assert.equal(assessmentOf({ ...low, hard: 1.5 }), undefined)
assert.equal(assessmentOf({ ...low, riskWhy: " " }), undefined)
assert.match(formatAssessment(low), /Only copy changes/)
assert.equal(assessTask({}, task).risk, "high")
assert.equal(assessTask({}, task, true).risk, "low")
assert.equal(assessTask(low, { ...task, files: ["src/store.ts"] }, true).risk, "high")
assert.equal(assessTask({ ...low, risk: "high" }, task, true).risk, "high")
assert(forbiddenSmall([{ status: "D", path: "copy.txt" }]))
console.log("The God supplies the small-work decision. Protected paths and deletions remain guarded.")
