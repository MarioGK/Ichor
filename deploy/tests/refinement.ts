import assert from "node:assert/strict"
import { refinement } from "../../src/god/refinement.ts"

type Expected =
  | { kind: "new" }
  | { kind: "ask" }
  | { kind: "target"; n: number; requirement: string }

const target = (n: number, requirement: string): Expected => ({ kind: "target", n, requirement })
const NEW: Expected = { kind: "new" }
const ASK: Expected = { kind: "ask" }

const cases: [label: string, text: string, context: readonly number[], expected: Expected][] = [
  ["negated creation", "Update Q42 to cover Safari, don't create a new quest", [], target(42, "cover Safari")],
  ["results qualifier", "Add a page for Q3 results", [], NEW],
  ["comparison", "Build a dashboard similar to Q42", [], NEW],
  ["named object", "Make this button larger", [], NEW],
  ["actual destination", "Add a results page to Q3", [], target(3, "Add a results page")],
  ["comparison inside update", "Update Q3 to build a dashboard similar to Q42", [], target(3, "build a dashboard similar to Q42")],
  ["results inside reply", "Also add a page for Q3 results", [42], target(42, "add a page for Q3 results")],
  ["another named object", "Make that panel wider", [42], NEW],
  ["demonstrative reply", "Make this cover Safari", [42], target(42, "cover Safari")],
  ["unresolved demonstrative", "Make this cover Safari", [], ASK],
  ["negative routing in reply", "Also cover Safari and do not open a separate ticket", [42], target(42, "cover Safari")],
  ["negative routing first", "Don't create a new quest. Update Q3 to include PDF", [], target(3, "include PDF")],
  ["routing after constraint", "Update Q3 to keep CSV, but never start a separate quest.", [], target(3, "keep CSV")],
  ["ambiguous despite routing", "Update Q3 or Q42 to cover Safari, don’t start another quest", [], ASK],
  ["explicit separate work", "Update Q42 to cover Safari, create a new quest", [], NEW],
  ["repair examples", "Check the stuck quests. Please open a focused self-repair quest for worker recovery. Q43:T3, Q62:T1 and Q84:T2 stalled.", [], NEW],
  ["repair shared cause", "Create a repair quest for the quota bug affecting Q43 and Q62", [], NEW],
  ["no repair quest", "Update Q43 and Q62, do not open a repair quest.", [], ASK],
  ["negated numbered update", "Add Safari, do not update Q42", [], NEW],
  ["negated reply update", "Also cover Safari, don’t change it", [42], NEW],
  ["negative requirement", "Update Q42 to cover Safari, don't drop Chrome", [], target(42, "cover Safari, don't drop Chrome")],
  ["conditional constraint", "Update Q42 to ensure we don't create a new quest on retry", [], target(42, "ensure we don't create a new quest on retry")],
  ["negative UI constraint", "Update Q42 to cover Safari, don't create a new quest button", [], target(42, "cover Safari, don't create a new quest button")],

  // Clear numbered updates and additions.
  ["Q update", "Update Q42 to also cover Safari", [], target(42, "cover Safari")],
  ["lowercase q and punctuation", "update q42 to cover Safari.", [], target(42, "cover Safari")],
  ["quest number with colon", "Please update quest 42: add Safari support", [], target(42, "add Safari support")],
  ["uppercase quest #", "QUEST #42 should also cover Safari!", [], target(42, "cover Safari")],
  ["modal keeps constraints", "Q42 needs to also keep iOS 16 support.", [], target(42, "keep iOS 16 support")],
  ["leading also with target at end", "Also add Safari support to quest #42.", [], target(42, "add Safari support")],
  ["target prefix", "For Q42, also cover Safari!", [], target(42, "cover Safari")],
  ["target suffix", "Also cover Safari on Q42", [], target(42, "cover Safari")],
  ["meaningful constraints preserved", "Update Q42 to cover Safari, but not Chrome; keep iOS 16 support.", [], target(42, "cover Safari, but not Chrome; keep iOS 16 support")],
  ["casing preserved in requirement", "UPDATE Q42 TO COVER SAFARI!", [], target(42, "COVER SAFARI")],
  ["dash routing punctuation", "Update q42 – also support Safari.", [], target(42, "support Safari")],
  ["same number repeated", "Update Q42 and Q42 to cover Safari", [], target(42, "cover Safari")],
  ["new quest button is a requirement", "Update Q42 to add a new quest button", [], target(42, "add a new quest button")],
  ["make target", "Make Q42 also cover Safari", [], target(42, "cover Safari")],
  ["also needs to", "Q42 also needs to cover Safari", [], target(42, "cover Safari")],
  ["should also", "Q42 should also cover Safari", [], target(42, "cover Safari")],
  ["explicit target wins reply context", "Update Q43 to cover Safari", [42], target(43, "cover Safari")],
  ["explicit target matches reply context", "Update Q42 to cover Safari", [42], target(42, "cover Safari")],

  // Direct contextual replies.
  ["also reply", "Also cover Safari", [42], target(42, "cover Safari")],
  ["also reply with duplicate context", "also cover Safari!", [42, 42], target(42, "cover Safari")],
  ["update it reply", "Update it to cover Safari", [42], target(42, "cover Safari")],
  ["it should also reply", "It should also cover Safari.", [42], target(42, "cover Safari")],
  ["make it reply", "Make it also cover Safari", [7], target(7, "cover Safari")],
  ["add to it reply", "Add Safari support to it", [42], target(42, "Add Safari support")],
  ["cover too reply", "Cover Safari too", [42], target(42, "Cover Safari")],
  ["polite also reply", "Can you also cover Safari?", [42], target(42, "cover Safari")],
  ["reply with invalid/duplicate context filtered", "Also cover Safari", [0, -1, Number.NaN, 42, 42], target(42, "cover Safari")],
  ["update ordinary subject in context", "Update the header to be blue", [42], target(42, "the header to be blue")],
  ["implicit update constraints", "Update it to cover Safari, but not Chrome", [42], target(42, "cover Safari, but not Chrome")],

  // Conflicting or unresolved refinement targets.
  ["two Q targets", "Update Q42 and Q43 to cover Safari", [], ASK],
  ["either Q target", "Update Q42 or Q43 to cover Safari", [], ASK],
  ["quest list", "Update quests 42 and 43 to cover Safari", [], ASK],
  ["mixed Q and quest", "Update Q42 and quest 43 to cover Safari", [], ASK],
  ["several reply targets", "Also cover Safari", [42, 43], ASK],
  ["unresolved it", "Update it to cover Safari", [], ASK],
  ["unresolved the quest", "Update the quest to cover Safari", [], ASK],
  ["several reply targets with update subject", "Update the header to be blue", [42, 43], ASK],
  ["unresolved it should", "It should also cover Safari", [], ASK],

  // Leave ordinary handling intact.
  ["bare also no context", "Also cover Safari", [], NEW],
  ["also alone", "Also", [42], NEW],
  ["also statement", "Also the build failed", [42], NEW],
  ["it statement with too", "It fails on Safari too", [42], NEW],
  ["independent work", "Add a copy button", [], NEW],
  ["independent work in reply context", "Add a copy button", [42], NEW],
  ["independent build in reply context", "Build a usage dashboard", [42], NEW],
  ["repeat without refinement marker", "Make the search button bigger", [42], NEW],
  ["separate quest request", "Make a separate quest to also cover Safari", [42], NEW],
  ["create new quest", "Create a new quest: cover Safari", [42], NEW],
  ["new quest heading", "New quest: cover Safari", [], NEW],
  ["track separately", "Track Safari separately from Q42", [42], NEW],
  ["keep separate", "Keep this separate", [42], NEW],
  ["also separately", "Also cover Safari separately", [42], NEW],
  ["not this quest", "Not Q42, make a new quest for Safari", [42], NEW],
  ["incidental seconds", "The build takes 42 seconds", [], NEW],
  ["compare release numbers", "Compare release 42 with 43", [], NEW],
  ["issue number", "Issue #42 is mentioned in the docs", [42], NEW],
  ["version number", "Version 42 ships soon", [], NEW],
  ["status lookup", "Status Q42?", [], NEW],
  ["what is doing", "What is quest 42 doing?", [], NEW],
  ["is done question", "Is Q42 done?", [42], NEW],
  ["does cover question", "Does Q42 cover Safari?", [], NEW],
  ["how going question", "How is Q42 going?", [], NEW],
  ["stop decision", "Stop Q42", [], NEW],
  ["independent work then a decision", "Add XLSX and pause quest 2", [], NEW],
  ["pause decision", "Pause quest 42", [42], NEW],
  ["approve decision", "Approve Q42", [], NEW],
  ["join decision", "Join Q42 and Q43", [], NEW],
  ["push decision", "Push Q42", [], NEW],
  ["mark done decision", "Mark quest 42 done", [], NEW],
  ["also stop decision", "Also stop it", [42], NEW],
  ["thanks reply", "Thanks!", [42], NEW],
  ["looks good reply", "Looks good.", [42], NEW],
  ["yes proceed reply", "Yes, proceed.", [42], NEW],
  ["unrelated question", "What's for lunch?", [42], NEW],
  ["unrelated failure report", "Safari is broken.", [42], NEW],
  ["subject statement with also", "We should also check the 42 px padding", [42], NEW],
  ["empty message", "", [42], NEW],
  ["whitespace message", "   ", [42], NEW],
]

const failures: unknown[] = []
for (const [label, text, context, expected] of cases) {
  const actual = refinement(text, context)
  const replay = refinement(text, context)
  console.log(JSON.stringify({ label, text, context, expected, actual, replay }))
  try {
    assert.deepEqual(actual, expected, label)
    assert.deepEqual(replay, actual, `${label}: deterministic replay`)
  } catch (error) { failures.push(error) }
}

if (failures.length) throw new AggregateError(failures, "Refinement classifications failed")

const frozen = Object.freeze([42])
assert.deepEqual(refinement("Also cover Safari", frozen), target(42, "cover Safari"), "frozen reply context")
assert.deepEqual(frozen, [42], "context is not mutated")

console.log(`Refinement resolver distinguished ${cases.length} table cases: numbered and reply refinements, conflicts and clarification, separate/independent work, incidental numbers, status, decisions and unrelated replies.`)
