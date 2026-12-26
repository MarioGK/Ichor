/** The settings without a browser: every one is explained, the search finds it, and saving never says more than is true. */
import { defaults } from "../../src/elastic.ts"
import { find } from "../../src/web/settings/find.ts"
import { busy, Keeper, onDevice, same, type Kept } from "../../src/web/settings/save.ts"
import { addressOf, may, type Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"
import { notOffered } from "../../src/rent-sizes.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { ORDERS, SETTINGS } from "../../src/rights.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }

// --- The list ---
const sentences = (s: string) => s.split(/[.?!](?:\s|$)/).filter(x => x.trim()).length
for (const t of tabs) {
  const at = `${t.place}/${t.id}`
  need(tabs.filter(x => x.place === t.place && x.id === t.id).length === 1, `${at} is there twice.`)
  need(/^[A-Z].*\.$/.test(t.what), `${at} says no sentence.`)
  need(Object.keys(t.items).length, `${at} has no setting.`)
  for (const [id, s] of Object.entries(t.items)) {
    need(s.name !== "Send right away", `${at}/${id} still offers automatic sending.`)
    need(s.id === id && s.name && s.name.length <= 45, `${at}/${id} has no good name.`)
    need(/^[A-Z@].*\.$/.test(s.what) && s.what.length <= 110, `${at}/${id} does not say in one short sentence what it does: ${s.what}`)
    need(s.help.length > 20 && s.help.length <= 260 && sentences(s.help) <= 3 && s.help !== s.what, `${at}/${id} has no good "?": ${s.help}`)
    need(!/\b(?:merge|T3 thread|websocket|Judge)\b/.test(`${s.name} ${s.what} ${s.help}`), `${at}/${id} uses words that nobody knows.`)
    const r = parseRoute(`#${addressOf(t.place, t.place === "ichor" ? undefined : "x1", t.id, id)}`)
    need(r.matched && r.target === id && (t.place === "ichor" ? r.id : r.quest) === t.id, `The address of ${at}/${id} does not lead there.`)
  }
}
need(tabs.find(t => t.place === "ichor" && t.id === "voice")?.who === "owner", "Only the owner should see Voice.")
need(!notOffered(defaults), "The usual machine is none that Agent 37 offers.")

// What a member may not change is not offered to them. The names here are the fields of the order `project`.
const fields: Record<string, string> = { "general/name": "name", "general/url": "url", "general/branch": "branch", "live/push": "push", "live/site": "live", "models/fallback": "fallback", "teach/words": "routing", "servers/rule": "rule", "servers/servers": "servers" }
for (const [k, field] of Object.entries(fields)) {
  const [tab, id] = k.split("/"), t = tabs.find(t => t.place === "god" && t.id === tab)!
  need((may(t.who, "member") && may(t.items[id!]!.who, "member")) === (SETTINGS as readonly string[]).includes(field), `A member is offered something else for ${field} than they may do.`)
}
need(ORDERS.rent.who === "owner" && !may(tabs.find(t => t.id === "rent")!.who, "member"), "A member sees what is spent.")
need(["rent.of", "rent.key", "rent.key.gone", "rent.end"].every(o => ORDERS[o as keyof typeof ORDERS].who === "owner") && !may(tabs.find(t => t.place === "god" && t.id === "rent")!.who, "member"), "A member sees or changes what one God may rent.")
need(addressOf("ichor", undefined, "teach") === "settings/teach" && parseRoute("#settings/teach").id === "teach", "The address of Teach for all Gods is wrong.")
need(addressOf("god", "x1", "teach") === "w/x1/setup/teach" && parseRoute("#w/x1/setup/teach").quest === "teach", "The address of Teach for one God is wrong.")

// --- The search ---
const seen = (role: Seen["role"]) => ({ role, live: { project: [], room: [], settings: [], server: [], habit: [] } } as unknown as Seen)
const ids = (q: string, role: Seen["role"] = "owner") => find(tabs, q, seen(role)).map(h => `${h.tab.id}/${h.item?.id ?? ""}`)
need(ids("loudness")[0] === "look/volume", "Loudness is not found.")
need(ids("LÒUD")[0] === "look/volume", "Accents and capitals matter.")
need(ids("budget month")[0] === "rent/month_usd", `Other words do not find it: ${ids("budget month")}`)
need(ids("money day").includes("rent/day_usd") && !ids("money day", "member").length, "A member finds money.")
need(ids("branch")[0] === "general/branch" && !ids("main branch", "member").includes("general/branch"), "A member finds the branch.")
need(!ids("xyzzy").length && !ids("  ").length, "Nothing is found as something.")
need(ids("name", "guest").every(x => !x.startsWith("general/")), "A guest finds things of a God.")

// --- Saving ---
const ms = { saved: 30, others: 30, undo: 120 }
let answer: ((a: Kept) => void)[] = [], sent: unknown[] = []
const keeper = <T>(v: T) => { answer = []; sent = []; return new Keeper<T>(v, x => { sent.push(x); return new Promise(r => { answer.push(r) }) }, ms) }
const tick = (t = 0) => Bun.sleep(t), is = (k: Keeper<any>, shown: unknown, state: string, what: string) => need(same(k.now.shown, shown) && k.now.state === state, `${what}: ${JSON.stringify(k.now)}`)

let k: Keeper<any> = keeper("a")
void k.keep("b"); is(k, "b", "saving", "It says saved before Ichor answered")
answer[0]!({ ok: true }); await tick(); is(k, "b", "saved", "After the answer")
need(k.now.before?.value === "a", "It cannot be undone.")
await tick(50); is(k, "b", "still", "Saved does not go away")
void k.undo(); is(k, "a", "saving", "Undo"); answer[1]!({ ok: true }); await tick(); is(k, "a", "saved", "Undone")
await tick(150); need(!k.now.before, "Undo stays for ever.")

k = keeper("a"); void k.keep("b"); answer[0]!({ ok: false, why: "Too long." }); await tick()
is(k, "b", "wrong", "What one wrote is lost after a no"); need(k.now.why === "Too long." && k.has === "a", "No reason.")
k.drop(); is(k, "a", "still", "Leave it")

k = keeper(1); void k.keep(2); void k.keep(3); answer[0]!({ ok: true }); await tick(); is(k, 3, "saving", "An old answer counts for a new value")
answer[1]!({ ok: true }); await tick(); is(k, 3, "saved", "Two quick changes"); need(k.now.before?.value === 1, "Undo goes only half way.")

k = keeper(false); void k.keep(true); answer[0]!({ ok: false, why: "No connection.", offline: true }); await tick(); is(k, true, "waiting", "Without a connection")
k.back(); is(k, true, "saving", "It does not go by itself afterwards"); answer[1]!({ ok: true }); await tick(); is(k, true, "saved", "Sent afterwards")

k = keeper("a"); void k.keep("b"); answer[0]!({ ok: false, why: "", offline: true }); await tick(); k.heard("c"); is(k, "b", "wrong", "Somebody else's newer value is written over without asking")
k.back(); need(sent.length === 1, "It is sent although somebody else was newer.")
k = keeper("a"); void k.keep("b"); answer[0]!({ ok: false, why: "", offline: true }); await tick(); k.heard("b"); is(k, "b", "saved", "It had arrived after all")

k = keeper("a"); k.heard("z"); is(k, "z", "others", "Somebody else changed it")
k = keeper("a"); k.follows = true; k.heard("z"); is(k, "z", "still", "What follows another setting is told as the work of somebody else")
k = keeper("a"); k.type("ab"); k.heard("z"); is(k, "ab", "typing", "Taken from under the hands"); need(k.now.why?.includes("Somebody else"), "Nobody says so.")
k = keeper("a "); void k.keep("b "); k.heard("b"); answer[0]!({ ok: true }); await tick(); is(k, "b", "saved", "As Ichor wrote it")
k = keeper("a"); k.type("a"); await k.keep(); is(k, "a", "still", "Nothing changed"); need(!sent.length, "It is sent although nothing changed.")
k = keeper("a"); { let calls = 0; k.watch(() => { calls++ }); k.open("n"); is(k, "n", "still", "What changed while nobody looked is told as news"); need(calls === 1, "Opening with a newer value did not notify watchers.") }
k = keeper("a"); void k.keep("b"); answer[0]!({ ok: true }); await tick(); is(k, "b", "saved", "Saved before reopen"); { let calls = 0; k.watch(() => { calls++ }); k.open("n"); is(k, "n", "still", "Reopen after save"); need(calls === 1, "Reopen after save did not notify watchers."); await tick(50); need(calls === 1, "Old saved timer fired after reopen.") }
// A new version waits for what is on its way, and for words under somebody's hands, but not for words that were left behind.
k = keeper("a"); k.type("ab"); need(!busy(k), "Words that nobody looks at any more hold up every new version for ever.")
{ const leave = k.watch(() => {}); need(busy(k), "A new version takes words from under the hands."); leave(); need(!busy(k), "It still waits after the tab is closed.") }
void k.keep("b"); need(busy(k), "A new version cuts off a change on its way."); answer[0]!({ ok: false, why: "", offline: true }); await tick(); need(busy(k), "A change that waits for the connection is lost by a new version.")
need(same(onDevice(() => {}, () => false), { ok: true, here: true, lost: true }) && same(onDevice(() => { throw new Error("full") }, () => true), { ok: true, here: true, lost: true }), "A device that keeps nothing says it does.")
console.log(`Settings: ${passed} checks of ${tabs.length} tabs with ${tabs.reduce((n, t) => n + Object.keys(t.items).length, 0)} settings.`)
process.exit(0)
