/** Tests src/undo-train.ts: which quests went live together, what is one quest's own, and the quest that takes one out. */
import { foundTrain, liveMates, madeOf, outQuest, ownTip, trainsOf, type Train, type TrainQuest } from "../../src/undo-train.ts"

let cases = 0
function same(what: string, got: unknown, want: unknown) {
  cases++
  const a = JSON.stringify(got), b = JSON.stringify(want)
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`)
}
const quest = (n: number, more: Partial<TrainQuest> = {}): TrainQuest =>
  ({ n, title: `Title ${n}`, goal: `Goal ${n}`, project: "p", state: "delivered", ...more })
const trains = (m: Map<number, Train>) => [...m].sort((a, b) => a[0] - b[0])

// Just before landing.
const lead = quest(5, { turn: { with: [7, 3], before: "b5" }, passed: "joined" })
const r7 = quest(7, { ride: 5, passed: "p7" }), r3 = quest(3, { ride: 5, passed: "p3" })
const three = [[3, { with: [5, 7], own: "p3" }], [5, { with: [3, 7], own: "b5" }], [7, { with: [3, 5], own: "p7" }]]
same("a train of three", trains(trainsOf([lead, r7, r3])), three)
same("a quest beside a train", trains(trainsOf([lead, r7, quest(9, { passed: "p9" }), r3])), three)
same("two trains in one group", trains(trainsOf([quest(1, { turn: { with: [2], before: "b1" } }), quest(4, { turn: { with: [6], before: "b4" } }),
  quest(2, { ride: 1, passed: "p2" }), quest(6, { ride: 4, passed: "p6" })])),
  [[1, { with: [2], own: "b1" }], [2, { with: [1], own: "p2" }], [4, { with: [6], own: "b4" }], [6, { with: [4], own: "p6" }]])
same("a rider that is not in turn.with", trains(trainsOf([quest(1, { turn: { with: [2], before: "b1" } }), quest(2, { ride: 1, passed: "p2" }), quest(8, { ride: 1, passed: "p8" })])),
  [[1, { with: [2], own: "b1" }], [2, { with: [1], own: "p2" }]])
same("a lead without turn.before, a rider without passed", trains(trainsOf([quest(1, { turn: { with: [2] }, passed: "joined" }), quest(2, { ride: 1 })])),
  [[1, { with: [2] }], [2, { with: [1] }]])
same("a lead whose riders are not landing", trains(trainsOf([quest(1, { turn: { with: [2], before: "b1" } })])), [])
same("no turn", trains(trainsOf([quest(1), quest(2)])), [])

// Live from before trains were recorded.
const oldLead = quest(1, { commit: "c", tip: "c", passed: "c" }), oldRider = quest(2, { commit: "c", passed: "p2" })
const oldBare = quest(3, { commit: "c" })
const elsewhere = [quest(4, { commit: "d" }), quest(5, { commit: "c", project: "other" })]
same("an old train with and without passed", trains(foundTrain(oldLead, [oldLead, oldRider, oldBare, ...elsewhere])),
  [[1, { with: [2, 3] }], [2, { with: [1, 3], own: "p2" }], [3, { with: [1, 2] }]])
same("asked for a rider", trains(foundTrain(oldRider, [oldLead, oldRider])), [[1, { with: [2] }], [2, { with: [1], own: "p2" }]])
same("an old single quest without tip", trains(foundTrain(oldRider, [oldRider, ...elsewhere])), [])
same("all with a tip", trains(foundTrain(oldLead, [oldLead, quest(2, { commit: "c", tip: "t2" })])), [])
same("no commit", trains(foundTrain(quest(1), [quest(1), quest(2)])), [])
const recorded = quest(1, { commit: "c", tip: "c", train: { with: [2], own: "b1" } })
same("a recorded train asked again", trains(foundTrain(recorded, [recorded, oldRider])), [])
same("a third quest beside a recorded train", trains(foundTrain(oldBare, [recorded, oldBare])), [])

// Its own version.
same("without a train the tip", ownTip(quest(1, { commit: "c", tip: "t" })), "t")
same("without a train and without tip", ownTip(quest(1, { commit: "c", passed: "p" })), undefined)
same("the own version of a train", ownTip(quest(1, { commit: "c", tip: "c", train: { with: [2], own: "b1" } })), "b1")
same("never the joined version as own", ownTip(quest(1, { commit: "c", tip: "c", train: { with: [2], own: "c" } })), undefined)
same("never the tip or the commit instead", ownTip(quest(1, { commit: "c", tip: "c", passed: "c", train: { with: [2] } })), undefined)

// Who is still live with it.
const me = quest(1, { commit: "c", train: { with: [6, 2, 3, 4, 5] } })
same("mates", liveMates(me, [me, quest(6, { commit: "c", state: "going" }), quest(2, { commit: "c" }), quest(3, { commit: "c", state: "stopped" }),
  quest(4, { commit: "new" }), quest(5, { commit: "c", project: "other" }), quest(7, { commit: "c" })]),
  [{ n: 2, title: "Title 2" }, { n: 6, title: "Title 6" }])
same("no train, no mates", liveMates(quest(1, { commit: "c" }), [quest(2, { commit: "c" })]), [])
same("no commit, no mates", liveMates(quest(1, { train: { with: [2] } }), [quest(2)]), [])

// The quest that was made for it.
const asked = quest(1, { train: { with: [2], made: 9 } })
same("made", madeOf(asked, [quest(9, { state: "working" })]), 9)
same("made and live", madeOf(asked, [quest(9)]), 9)
same("made and stopped", madeOf(asked, [quest(9, { state: "stopped" })]), undefined)
same("made and gone", madeOf(asked, [quest(9, { project: "other" })]), undefined)
same("none made", madeOf(quest(1), [quest(9)]), undefined)

// What the new quest is told.
const gone = quest(12, { title: "Green button", goal: "Make the button green.", base: "base1", commit: "live1", train: { with: [13, 14], own: "own1" } })
const out = outQuest(gone, [{ n: 13, title: "Blue title" }, { n: 14, title: "Red footer" }])
same("title", out.title, "Take quest 12 out: Green button")
same("words", out.words, ["Take quest 12 out and keep the others and all newer work."])
for (const part of ['quest 12 ("Green button")', 'quest 13 ("Blue title")', 'quest 14 ("Red footer")', "Make the button green.", "only that", "Stored data stays", "live1", "from base1 to own1"])
  same(`goal says ${part}`, out.goal.includes(part), true)
same("does not build on a quest", out.goal.startsWith("Builds on quest"), false)
const unsure = outQuest({ ...gone, train: { with: [13] } }, [{ n: 13, title: "Blue title" }]).goal
same("says that its own version is not known", [unsure.includes("own version is not known"), unsure.includes("from base1")], [true, false])
const long = "x".repeat(20_000)
const many = Array.from({ length: 20 }, (_, i) => ({ n: 100 + i, title: long }))
const big = outQuest({ ...gone, title: long, goal: `${"y".repeat(1500)}${"z".repeat(100)}` }, many)
same("limits", [big.title.length <= 120, big.goal.length <= 8000, big.goal.includes("y".repeat(1500)), big.goal.includes("z".repeat(10))], [true, true, true, false])
same("every mate is named", many.every(m => big.goal.includes(`quest ${m.n} (`)), true)
same("the last line stays", big.goal.endsWith("from base1 to own1."), true)

console.log(`undo-train: ${cases} cases passed`)
