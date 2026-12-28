/** Deterministic fixtures for review-to-review plan comparisons. */
import assert from "node:assert/strict"
import type { PlanBrief, PlanDraft, PlanReply, PlanTurn } from "../../src/plan-draft.ts"

assert.ok(await Bun.file(new URL("../../src/web/game/plan-changes.ts", import.meta.url)).exists(),
  "Plan reviews need a comparison with the last opened review")
const { planChanges } = await import("../../src/web/game/plan-changes.ts")

function brief(project: string, title: string, goal: string, proof: string, after: number[] = [], reviewOnly = false): PlanBrief {
  return { project, title, goal, proof, after, ...(reviewOnly ? { reviewOnly: true } : {}) }
}

function reviewTurn(text: string, briefs: PlanBrief[], proof: string, extra: Partial<PlanReply> = {}): PlanTurn {
  return { text: "Continue.", reply: { phase: "review", text, briefs, proof, ...extra } }
}

function questionTurn(text: string): PlanTurn {
  return {
    text: "Please explain.",
    reply: {
      phase: "doubts", text, question: "Which failure matters?",
      choices: [{ label: "First", detail: "Keep the first path." }, { label: "Second", detail: "Try the other path." }],
    },
  }
}

function makeDraft(turns: PlanTurn[], extra: Partial<PlanDraft> = {}): PlanDraft {
  return { id: "draft-1", by: "owner", version: 1, updated: 1, projects: ["a", "b", "c"], turns, ...extra }
}

// Missing, legacy, non-review and invalid baselines do not guess a comparison.
const first = reviewTurn("First review", [brief("a", "One", "Do one.", "Check one.")], "Overall one.")
assert.equal(planChanges(makeDraft([])), undefined)
assert.equal(planChanges(makeDraft([{ text: "Wish" }, first])), undefined)
assert.equal(planChanges(makeDraft([{ text: "Wish" }, first], { reviewedTurn: 1 })), undefined)
assert.equal(planChanges(makeDraft([{ text: "Wish" }, first], { reviewedTurn: 0 })), undefined)
assert.equal(planChanges(makeDraft([{ text: "Wish" }, first], { reviewedTurn: 1, compareTurn: 0 })), undefined)
assert.equal(planChanges(makeDraft([{ text: "Wish" }, first], { reviewedTurn: 9 })), undefined)
const brokenReview: PlanTurn = { text: "broken", reply: { phase: "review", text: "Broken", briefs: [], proof: "Missing briefs." } }
const later = reviewTurn("Later", [brief("a", "One", "Do one.", "Check one.")], "Overall one.")
assert.equal(planChanges(makeDraft([brokenReview, later], { reviewedTurn: 0 })), undefined)
assert.equal(planChanges(makeDraft([first, { text: "broken", reply: { phase: "review", text: "Broken", briefs: [], proof: "" } }], { reviewedTurn: 0 })), undefined)
const question = questionTurn("What fails?")
assert.equal(planChanges(makeDraft([first, question, later], { reviewedTurn: 1 })), undefined)
assert.equal(planChanges(makeDraft([first, { text: "x", reply: { phase: "review", text: "Duplicate", briefs: [brief("a", "One", "A", "P"), brief("a", "One", "B", "Q")], proof: "P" } }], { reviewedTurn: 0 })), undefined)
console.log("Missing, legacy, non-review and invalid baselines return undefined.")

// Three reviews with the middle skipped and intervening questions.
const buildA = brief("a", "Build helper", "Keep drafts private.\nRemove old note.\nDocument the flow.", "Run helper checks.")
const integrationA = brief("b", "Check integration", "Run combined check.", "Run browser checks.", [0])
const reviewA = reviewTurn("Review A", [buildA, integrationA], "All plan checks pass.", { sources: [{ title: "Old source", finding: "Old finding." }] })
const reviewB = reviewTurn("Review B", [
  brief("a", "Build helper", "Keep drafts private.\nAdd temporary requirement.\nDocument the flow.", "Run helper checks."),
  integrationA,
], "All plan checks pass.")
const buildC = brief("a", "Build helper", "Keep drafts private.\nDocument the flow clearly.", "Run helper checks twice.")
const integrationC = brief("b", "Check integration", "Run combined check.", "Run browser checks.", [0])
const researchC = brief("c", "Research options", "Review options.", "Show findings.", [0])
const reviewC = reviewTurn("Review C", [buildC, integrationC, researchC], "All plan checks pass in the browser.", {
  sources: [{ title: "New source", finding: "New finding." }],
})
const three = makeDraft([
  { text: "Plan this." },
  reviewA,
  { text: "Revise the helper." },
  questionTurn("Which draft risk?"),
  reviewB,
  { text: "Drop the temporary requirement and add research." },
  questionTurn("Which check counts?"),
  reviewC,
], { reviewedTurn: 1 })
const expectedThree = [
  { kind: "dropped", title: "Build helper", before: "Remove old note." },
  { kind: "revised", title: "Build helper", before: "Document the flow.", after: "Document the flow clearly." },
  { kind: "check", title: "Build helper", before: "Run helper checks.", after: "Run helper checks twice." },
  { kind: "added", title: "Research options", after: "Review options." },
  { kind: "check", title: "Overall proof", before: "All plan checks pass.", after: "All plan checks pass in the browser." },
] as const
assert.deepEqual(planChanges(three), { base: 1, current: 7, changes: expectedThree })
assert(!JSON.stringify(planChanges(three)).includes("Add temporary requirement"))
assert.deepEqual(planChanges({ ...three, reviewedTurn: 7, compareTurn: 1 }), { base: 1, current: 7, changes: expectedThree })
assert.equal(planChanges({ ...three, reviewedTurn: 3 }), undefined)
console.log("The third review compares directly with the first when the middle review was skipped and questions intervened.")

// Reordering briefs and equivalent dependency indices is unchanged, including narrative and source churn.
const reorderedA = reviewTurn("Same plan", [
  brief("a", "First", "Do first.", "Check first."),
  brief("b", "Second", "Do second.", "Check second."),
  brief("a", "Third", "Do third.", "Check third.", [0]),
], "Same overall proof.", { sources: [{ title: "One", finding: "One." }] })
const reorderedB = reviewTurn("Different narrative", [
  brief("b", "Second", "Do second.", "Check second."),
  brief("a", "First", "Do first.", "Check first."),
  brief("a", "Third", "Do third.", "Check third.", [1]),
], "Same overall proof.", { sources: [{ title: "Two", finding: "Two." }] })
const unchanged = makeDraft([reorderedA, questionTurn("Any doubt?"), reorderedB], { reviewedTurn: 0 })
const snapshot = JSON.stringify(unchanged)
assert.deepEqual(planChanges(unchanged), { base: 0, current: 2, changes: [] })
assert.equal(JSON.stringify(unchanged), snapshot)
assert.deepEqual(planChanges({ ...unchanged, reviewedTurn: 2, compareTurn: 0 }), { base: 0, current: 2, changes: [] })
assert.deepEqual(planChanges({ ...unchanged, turns: [reorderedA, reorderedB] }), { base: 0, current: 1, changes: [] })
console.log("Reordered briefs and equivalent dependencies report no changes and turns are not mutated.")

// Duplicate titles across projects stay separate while project, research-only, proof and renamed title changes are included.
const fieldsBefore = reviewTurn("Fields before", [
  brief("a", "Shared", "Check A.", "Proof A."),
  brief("b", "Shared", "Check B.", "Proof B."),
  brief("c", "Move me", "Move goal.", "Move proof."),
  brief("a", "Depends", "Use deps.", "Show deps.", [0, 1]),
], "Same overall proof.")
const fieldsAfter = reviewTurn("Fields after", [
  brief("b", "Shared", "Check B.", "Proof B changed.", [], true),
  brief("a", "Shared", "Check A.", "Proof A changed."),
  brief("b", "Move me", "Move goal.", "Move proof."),
  brief("a", "Depends", "Use deps.", "Show deps.", [1, 0]),
], "Same overall proof.")
const fields = makeDraft([fieldsBefore, fieldsAfter], { reviewedTurn: 0 })
assert.deepEqual(planChanges(fields), {
  base: 0, current: 1,
  changes: [
    { kind: "revised", title: "Shared", before: "Standard", after: "Research only" },
    { kind: "check", title: "Shared", before: "Proof B.", after: "Proof B changed." },
    { kind: "check", title: "Shared", before: "Proof A.", after: "Proof A changed." },
    { kind: "revised", title: "Move me", before: "c", after: "b" },
  ],
})
console.log("Duplicate titles matched by project and title; project, research-only and exact proof changes appear.")

// Requirement adds, prerequisite changes, unambiguous renames and ambiguous replacements.
const reqBefore = reviewTurn("Requirements before", [
  brief("a", "Base", "Do base.", "Check base."),
  brief("a", "Next", "Then next.", "Check next.", [0]),
], "Proof base.")
const reqAfter = reviewTurn("Requirements after", [
  brief("a", "Base", "Do base.\nNew requirement.", "Check base."),
  brief("a", "Next", "Then next.", "Check next."),
], "Proof base.")
assert.deepEqual(planChanges(makeDraft([reqBefore, reqAfter], { reviewedTurn: 0 })), {
  base: 0, current: 1,
  changes: [
    { kind: "added", title: "Base", after: "New requirement." },
    { kind: "revised", title: "Next", before: "Base", after: "None" },
  ],
})

const renameBefore = reviewTurn("Old name", [brief("a", "Old name", "Keep this goal.\nRemove me.", "Keep proof.")], "Overall.")
const renameAfter = reviewTurn("New name", [brief("a", "New name", "Keep this goal.", "Keep proof.")], "Overall.")
assert.deepEqual(planChanges(makeDraft([renameBefore, renameAfter], { reviewedTurn: 0 })), {
  base: 0, current: 1,
  changes: [
    { kind: "revised", title: "New name", before: "Old name", after: "New name" },
    { kind: "dropped", title: "New name", before: "Remove me." },
  ],
})

const ambiguousBefore = reviewTurn("Two candidates", [
  brief("a", "First", "Shared goal.", "Proof one."),
  brief("a", "Second", "Shared goal.", "Proof two."),
], "Overall.")
const ambiguousAfter = reviewTurn("Ambiguous", [brief("a", "Merged", "Shared goal.", "Proof one.")], "Overall.")
assert.deepEqual(planChanges(makeDraft([ambiguousBefore, ambiguousAfter], { reviewedTurn: 0 })), {
  base: 0, current: 1,
  changes: [
    { kind: "added", title: "Merged", after: "Shared goal." },
    { kind: "dropped", title: "First", before: "Shared goal." },
    { kind: "dropped", title: "Second", before: "Shared goal." },
  ],
})
console.log("Requirement additions, prerequisite changes, unambiguous renames and ambiguous replacements are distinct.")

// Long goals stay bounded as one change; valid proof wording remains exact.
const longOldGoal = Array.from({ length: 150 }, (_, index) => `Requirement ${index + 1}.`).join("\n")
const longNewGoal = longOldGoal + "\nRequirement 151."
const longOld = reviewTurn("Long old", [brief("a", "Long", longOldGoal, "Old check.")], "Old overall.")
const longNew = reviewTurn("Long new", [brief("a", "Long", longNewGoal, "New check.")], "New overall.")
const longResult = planChanges(makeDraft([longOld, longNew], { reviewedTurn: 0 }))
assert.equal(longResult?.changes.length, 3)
assert.deepEqual(longResult?.changes[0], { kind: "revised", title: "Long", before: longOldGoal, after: longNewGoal })
assert.deepEqual(longResult?.changes[1], { kind: "check", title: "Long", before: "Old check.", after: "New check." })
assert.deepEqual(longResult?.changes[2], { kind: "check", title: "Overall proof", before: "Old overall.", after: "New overall." })

const hugeProof = "a".repeat(25_000)
const hugeNewProof = "b".repeat(25_000)
const huge = planChanges(makeDraft([
  reviewTurn("Old huge", [brief("a", "Huge", "Goal.", hugeProof)], "Overall."),
  reviewTurn("New huge", [brief("a", "Huge", "Goal.", hugeNewProof)], "Overall."),
], { reviewedTurn: 0 }))
assert.equal(huge?.changes.length, 1)
assert.ok((huge?.changes[0]?.before?.length ?? Infinity) < 20_100)
assert.ok((huge?.changes[0]?.after?.length ?? Infinity) < 20_100)
console.log("Long goals and oversized text stay bounded while normal proof wording is exact.")

console.log("Plan review comparisons cover baseline selection, all four change kinds, reordering and legacy drafts.")
