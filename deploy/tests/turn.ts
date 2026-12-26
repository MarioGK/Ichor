/** The turn to land: who gets it, for how long, and what has to let it go first. */
import { inTheWay, keepsTurn, TURN, turns, turnWhy, type InLine } from "../../src/turn.ts"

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
eq(turns([q(1, t(5, "a")), q(2, c("b"))], NOW).give, [2], "it does not wait for a turn elsewhere")
eq(turns([q(1, t(TURN.most / 60_000 + 1, "a")), q(2, c("a"))], NOW), { give: [2], end: [1] }, "after twenty minutes the next one has it")
eq(turns([q(1, t(90, "a"))], NOW), { give: [], end: [] }, "but only when somebody waits")
eq(turns([q(1, { clash: { files: [] } }), q(2, c("b"))], NOW).give, [1], "a clash whose files are not known counts for all")

eq(turns([q(1, t(90, "a"))], NOW, true).end, [1], "a finished quest that is held up counts as waiting too")
const at = { at: 0, files: [] }
eq([keepsTurn({ state: "working", proven: false, turn: at }), keepsTurn({ state: "judging", proven: true, turn: at }), keepsTurn({ state: "pushing", proven: false, turn: at }), keepsTurn({ state: "working", proven: false, turn: { ...at, let: 2 } })], [false, true, true, true], "what is ready goes first, until the turn is nearly over or two have gone before it")

const holders = [{ n: 7, files: ["src/a.ts"] }, { n: 8, files: ["src/b.ts"] }]
eq([...inTheWay("@file 1 src/a.ts\n@file 2 src/c.ts", holders)], [[1, 7]], "while it is being joined, its clashing files are kept free")
eq([...inTheWay("@file 1 src/a.ts\n@joined 7", holders)], [], "once it is joined, the same file alone is no reason")
eq([...inTheWay("@file 1 src/a.ts\n@joined 7\n@way 1 7", holders)], [[1, 7]], "but a real clash is")
eq([...inTheWay("@file 7 src/a.ts", holders)], [], "nobody is in its own way")
if (!turnWhy(49).includes("quest 49 changes the same places")) throw new Error(turnWhy(49))
console.log("All turn tests passed.")
