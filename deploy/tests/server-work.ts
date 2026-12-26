/** What runs on a machine besides agents is shown there: tests of quests, and the whole check after going live. */
import { testsByServer } from "../../src/web/game/server-work.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const test = (server: string, at = 5) => ({ at, what: "step", step: "test", server })
const quest = (n: number, o: object) => ({ id: `q${n}`, n, project: "p", title: `Wish ${n}`, state: "judging", events: [test("rented")], ...o })
const projects = [{ id: "p", name: "Lantern" }, { id: "old", name: "Old", archived: 1 }] as any
const see = (quests: object[], ps = projects) => testsByServer(quests as any, ps)

const one = see([quest(1, {})]).get("rented")!
need(one.length === 1 && one[0]!.does === "Quest 1: Wish 1" && one[0]!.href === "w/p/quest/q1" && one[0]!.since === 5, "one quest in its test")
const both = see([quest(3, { events: [test("rented", 9)] }), quest(1, {}), quest(2, { events: [test("own")] })])
need(both.get("rented")!.length === 1 && both.get("rented")![0]!.does === "Quests 1 and 3 together" && both.get("rented")![0]!.since === 5 && both.get("own")!.length === 1, "tested together is one run, each server its own")
need(see([quest(4, { turn: { with: [6, 5] } })]).get("rented")![0]!.does === "Quests 4, 5 and 6 together", "who rides along is named")
for (const [what, o] of Object.entries({
  "waits for a place": { events: [test("rented"), { at: 6, what: "waits" }] }, "is with the Angel": { judge: { started: 1 } },
  "is live": { state: "delivered" }, "is built": { state: "working" }, "is of an archived workspace": { project: "old" }, "has no events": { events: undefined },
})) need(!see([quest(1, o)]).size, `not a test: ${what}`)
need(see([quest(1, { judge: { started: 1, ended: 2 } })]).size === 1, "a test after the Angel, before going live")
const after = (on?: object, state = "waits") => see([], [{ id: "p", name: "Lantern", after: { state, on } }] as any)
need(after({ server: "rented", since: 3 }).get("rented")![0]!.does.startsWith("The whole check"), "the whole check is shown where it runs")
need(!after().size && !after({ server: "rented", since: 3 }, "ok").size, "and only while it runs")
console.log("What runs on each machine: passed.")
