/** Each quest has its own group of threads in T3 Code: the same on every server, with a real icon and a colour that T3 Code knows. */
import { mkdtempSync, rmSync } from "node:fs"
process.env.ICHOR_HOME = mkdtempSync("/tmp/ichor-groups-"); process.env.ICHOR_TEST = "1"; delete process.env.TS_KEY; delete process.env.TS_KEY_FILE
const { groupLine, groupOf } = await import("../../src/groups.ts")
const { save } = await import("../../src/store.ts")
const { titles } = await import("../../src/t3.ts")
let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
const quest = (id: string, n: number, title: string, project = "p") => save("quest", { id, n, project, title, goal: "g", words: [], state: "working", at: 1, round: 1 } as never)
const a = quest("a", 12, "Search finds messages of all Gods"), b = quest("b", 13, "Search finds messages of all Gods")
const g = groupOf(a), COLORS = "gray red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose".split(" ")
ok("a group has the number and the name of its quest", g.name === "#12 Search finds messages of all Gods", `${g.icon.name}, ${g.icon.color}`)
ok("its id is a UUID, and the same each time", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(g.id) && groupOf({ ...a }).id === g.id)
ok("two quests never share a group, and look different beside each other", groupOf(b).id !== g.id && groupOf(b).icon.color !== g.icon.color)
ok("icon and colour have the form that T3 Code takes", Array.from({ length: 60 }, (_, n) => groupOf({ id: `${n}`, n, title: "x" })).every(x => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(x.icon.name) && COLORS.includes(x.icon.color)))
ok("the icon fits the title", [["An honest time estimate", "hourglass"], ["Cite a passage in a message", "quote"], ["Urgent: servers are full", "siren"], ["The God cuts a big wish", "scissors"], ["Xyz", "swords"]].every(([t, i]) => groupOf({ id: "x", n: 1, title: t! }).icon.name === i))
ok("a long name is cut", groupOf({ id: "c", n: 1, title: "word ".repeat(60) }).name.length <= 60)
const all = [titles.leader(a, "Mira"), titles.party(a, { n: 1, title: "t" } as never), titles.check(a, { n: 1, title: "t" } as never), titles.shortCheck(a), titles.judge(a)]
ok("Leader, builders, checks and Angel get the same line", new Set(all.map(t => groupLine({ id: "p" }, t))).size === 1 && groupLine({ id: "p" }, all[0]!).includes(g.id))
ok("the God, and a quest of another workspace, get none", groupLine({ id: "p" }, titles.god({ name: "P" } as never)) === "" && groupLine({ id: "other" }, all[0]!) === "")
rmSync(process.env.ICHOR_HOME, { recursive: true, force: true })
console.log(bad ? `FAIL: ${bad} wrong` : "Groups work.")
process.exit(bad ? 1 : 0)
