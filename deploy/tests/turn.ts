/** The turn to land: who gets it, for how long, and what has to let it go first. */
import { TURN, turns, turnWhy, type InLine } from "../../src/turn.ts"

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const q = (n: number, more: Partial<InLine> = {}): InLine => ({ n, at: n, round: 1, ...more })
const NOW = 100 * 60_000
const c = (...files: string[]) => ({ clash: { files } }), t = (min: number, ...files: string[]) => ({ turn: { at: NOW - min * 60_000, files } })

eq(turns([q(1)], NOW), { give: [], end: [] }, "without a clash nobody needs a turn")
eq(turns([q(2, c("a")), q(1, c("a"))], NOW).give, [1], "the oldest first, one at a time")
eq(turns([q(1, c("a")), q(2, { ...c("a"), passed: true })], NOW).give, [2], "the one that the Angel passed is nearest to live")
eq(turns([q(1, c("a")), q(2, { ...c("a"), round: 3 })], NOW).give, [2], "then the one that came through more rounds")
eq(turns([q(1, c("a")), q(2, c("b")), q(3, c("a", "b"))], NOW).give, [1, 2], "other places, another turn at the same time")
eq(turns([q(1, t(5, "a")), q(2, c("a"))], NOW), { give: [], end: [] }, "it waits while the other has the turn")
eq(turns([q(1, t(5, "a")), q(2, { ...c("a"), passed: true })], NOW).give, [2], "one that is passed does not wait for one that still has to be tried")
eq(turns([q(1, { ...t(5, "a"), passed: true }), q(2, { ...c("a"), passed: true })], NOW).give, [], "but for one that is passed too")
eq(turns([q(1, t(5, "a")), q(2, c("b"))], NOW).give, [2], "it does not wait for a turn elsewhere")
eq(turns([q(1, t(TURN.most / 60_000 + 1, "a")), q(2, c("a"))], NOW), { give: [2], end: [1] }, "after twenty minutes the next one has it")
eq(turns([{ ...q(1, t(TURN.train / 60_000 + 60, "a")), joined: true }, q(2, c("a"))], NOW), { give: [], end: [] }, "what is joined keeps its turn, however long it waits for its test")
eq(turns([q(1, t(90, "a"))], NOW), { give: [], end: [] }, "but only when somebody waits")
eq(turns([q(1, { clash: { files: [] } }), q(2, c("b"))], NOW).give, [1], "a clash whose files are not known counts for all")

if (!turnWhy(49).includes("quest 49 changes the same places")) throw new Error(turnWhy(49))
console.log("All turn tests passed.")
