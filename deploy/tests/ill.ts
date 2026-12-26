/** Whose fault it is when a server starts nothing, and that such a server gets no new work until its check passes. */
import { blames, due, illTiming, isIll, mark, shuns, well, words } from "../../src/ill.ts"
import { place } from "../../src/servers.ts"
import * as store from "../../src/store.ts"
import type { Project } from "../../src/types.ts"

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
for (const s of store.all("server")) store.remove("server", s.id)
const load = { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 }
for (const id of ["one", "two"]) { store.save("server", { id, ssh: null, on: true }); store.show("server", { ...store.get("server", id)!, load }) }
const p = store.save("project", { id: "a", name: "A", url: "u", branch: "main", rule: "any", servers: [], push: "alone", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } }) as Project
const at = (q?: string) => { const s = place(p, q, undefined, undefined, true); return "id" in s ? s.id : s }
const server = (id: string) => store.get("server", id)!

eq(words("The server one started nothing: no branch 'ichor/q12-1-ab' at /home/x/y (3 tries)"), words("The server one started nothing: no branch 'ichor/q99-4-zz' at /home/x/z (5 tries)"), "names and numbers do not count")
const lost = "one cannot get the repository: ERROR An active project already exists for '/home/x'."
eq(blames("one", "a", "q1", lost), true, "the repository has nothing to do with the quest")
eq([isIll(server("one"), "a"), isIll(server("one"), "b"), at("q1")], [true, false, "two"], "it gets no new work of this workspace, and the quest goes to the other one")
blames("two", "a", "q1", lost.replace("one", "two"))
eq((at("q1") as { cause: string }).cause, "room", "when none works the quest waits, and nothing is asked of the owner")
const n = server("one").ill!.a!.next
eq([due(n - 1_000).length, due(n + 1_000).length], [0, 2], "it is tried again after a minute")
mark("one", "a", lost); mark("one", "a", lost)
eq(Math.round((server("one").ill!.a!.next - Date.now()) / illTiming.firstMs), 4, "and then less often")
well("one", "a"); well("two", "a")
eq([server("one").ill, at("q1") !== undefined], [undefined, true], "after its check it works again")

const no = (id: string, what: string) => `The server ${id} started nothing: ${what}`
eq([blames("one", "a", "q1", no("one", "it is busy")), isIll(server("one"), "a")], [false, false], "once is chance")
eq([blames("one", "a", "q2", no("one", "it is busy")), isIll(server("one"), "a")], [true, true], "two quests, the same words: the server")
well("one", "a")
blames("one", "a", "q3", no("one", "no such branch 'x'"))
eq([blames("one", "a", "q3", no("one", "no such branch 'x'")), isIll(server("one"), "a"), shuns("one", "a", "q3"), at("q3"), shuns("one", "a", "q4")], [true, false, true, "two", false], "one quest twice: it goes elsewhere, and others still work there")
blames("two", "a", "q3", no("two", "no such branch 'x'"))
eq([blames("two", "a", "q3", no("two", "no such branch 'x'")), isIll(server("two"), "a")], [false, false], "refused everywhere, it is the quest, and no server is closed for it")
eq(blames("one", "a", "q5", "The model x has reached its limit."), false, "nor is a limit the server's")
// A constrained probe for the preferred Angel server must defer to normal placement.
const disabled = no("one", 'Provider instance "opencode" is disabled for project abcdef00')
const preferred = () => place(p, "q6", "opencode/cliproxy/flash", s => s.id === "one", true)
eq("id" in preferred(), true, "a working preferred server comes first")
blames("one", "a", "q6", disabled)
blames("one", "a", "q6", disabled)
eq("full" in preferred(), true, "a narrow preference cannot override two refusals")
eq(at("q6"), "two", "the review can run on the other server")
eq(at("q7"), "one", "other quests keep their preference")
eq("id" in place(p, "q6", "opencode/cliproxy/flash", s => s.id === "one"), true, "real placement can still retry the only compatible server")
console.log("A server that starts nothing: passed.")
process.exit(0)
