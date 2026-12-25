/** Pages get only what changed, and a page that comes back only what it missed; in the end it holds the same as a fresh one. */
import { startLive } from "../live-kit.ts"
const big = { plan: { summary: "s".repeat(8_000), tests: [], risks: [], assumed: [] }, goal: "g".repeat(4_000) }
const quests = Array.from({ length: 30 }, (_, n) => ({ id: `q${n}`, n: n + 1, project: "harbor", title: `Quest ${n}`, words: [], state: "paused", at: n + 1, round: 0, by: "mem", ...big }))
const x = await startLive({ quest: quests })
if (!x) { console.log("SKIPPED: there is no Python here, so nothing can be heard on this machine."); process.exit(0) }
let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
type Sock = ReturnType<typeof x.socket>
/** What a page holds, made the way the page does it. */
function page() {
  const docs = new Map<string, any>()
  let read = 0, mark = "", lost = 0
  return {
    docs, mark: () => mark, lost: () => lost, begin() { read = 0 },
    take(s: Sock) {
      for (; read < s.told.length; read++) {
        const m = s.told[read]!.m
        if (m.mark) mark = m.mark
        if (m.hello) {
          if (!m.more) docs.clear()
          for (const [k, l] of Object.entries(m.docs)) for (const d of l as any[]) docs.set(`${k} ${d.id}`, d)
          for (const g of m.gone ?? []) docs.delete(`${g.kind} ${g.id}`)
        } else if (m.kind && m.set) {
          const key = `${m.kind} ${m.id}`, old = docs.get(key)
          if (!old) { lost++; continue }
          const d = { ...old, ...m.set }; for (const k of m.drop ?? []) delete d[k]
          docs.set(key, d)
        } else if (m.kind) m.gone ? docs.delete(`${m.kind} ${m.gone}`) : docs.set(`${m.kind} ${m.doc.id}`, m.doc)
      }
      // The load of the server is new every two seconds, so it never stays the same.
      return JSON.stringify([...docs].filter(([k]) => !k.startsWith("server")).sort(([a], [b]) => a < b ? -1 : 1).map(([k, d]) => [k, Object.fromEntries(Object.entries(d).sort(([a], [b]) => a < b ? -1 : 1))]))
    },
  }
}
const fresh = async (user: string) => { const s = x.socket(user); await s.until("a start", m => m.hello); const p = page(), t = p.take(s); s.close(); return t }
/** Everything that was on its way is there when the answer to a question is. */
const settle = async (s: Sock) => { const n = s.told.length; s.raw("?"); for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(2)) if (s.told.slice(n).some(t => t.m.mark && !t.m.hello)) return; throw new Error("No answer to a question") }
const say = (s: Sock, n: number) => s.send("say", { id: Date.now().toString(16).padStart(12, "0") + String(n).padStart(12, "0"), project: "harbor", text: `Note ${n}`, media: [] })
try {
  const boss = x.socket("owner", "")
  await boss.until("a start", m => m.hello)
  for (const user of ["owner", "mem"]) {
    let s = x.socket(user, "")
    const p = page(), whole = (await s.until("a start", m => m.hello)).size
    const change = async (n: number) => {
      boss.send("quest", { id: `q${n}`, what: "resume" }); boss.send("quest", { id: `q${n}`, what: "pause" })
      boss.send("project", { id: "harbor", name: `Harbor ${user} ${n}` }); say(boss, n)
      await settle(boss)
    }
    for (let n = 0; n < 5; n++) await change(n)
    await settle(s)
    const one = p.take(s)
    ok(`${user}: with parts the page holds the same as a fresh one`, one === await fresh(user) && p.lost() === 0)
    // The first change of a quest after a start of Ichor goes whole: nobody knows yet what was told before.
    const seen = new Set<string>(), sizes = s.told.filter(t => t.m.kind === "quest" && (user === "mem" || seen.size === seen.add(t.m.id ?? t.m.doc.id).size)).map(t => t.size), full = JSON.stringify(quests[0]).length
    ok(`${user}: a change of a quest is small`, sizes.length > 0 && Math.max(...sizes) < full / 4, `at most ${Math.max(...sizes)} of ${full} signs`)
    // The connection breaks, and things go on.
    s.close()
    for (let n = 5; n < 9; n++) await change(n)
    s = x.socket(user, encodeURIComponent(p.mark())); p.begin()
    const back = await s.until("what it missed", m => m.hello)
    ok(`${user}: a page that comes back gets only what it missed`, back.m.more === true && back.size < whole / 3, `${back.size} of ${whole} signs`)
    await settle(s)
    ok(`${user}: and then holds the same as a fresh one`, p.take(s) === await fresh(user))
    // What it may see is different now: everything anew.
    if (user === "mem") {
      s.close()
      boss.send("people.remove", { project: "harbor", user: "mem" })
      await settle(boss)
      s = x.socket(user, encodeURIComponent(p.mark())); p.begin()
      const again = await s.until("a start", m => m.hello)
      ok("mem: taken out of a God, the page gets everything anew, without it", !again.m.more && !JSON.stringify(again.m).includes("Note 8"))
      ok("mem: and holds the same as a fresh one", p.take(s) === await fresh(user))
    }
    s.close()
  }
  const wrong = x.socket("owner", "000000000000.5.abc")
  ok("a mark from before a restart brings everything", !(await wrong.until("a start", m => m.hello)).m.more)
  const old = x.socket("owner"); await old.until("a start", m => m.hello)
  boss.send("project", { id: "harbor", name: "For old pages" })
  ok("a page of an older version gets whole documents", (await old.until("a God", m => m.kind === "project" && m.doc?.id === "harbor")).m.doc?.name === "For old pages")
} catch (e) { console.error(e); bad++ } finally { await x.close() }
console.log(bad ? `FAIL: ${bad} wrong` : "The feed is lean and right.")
process.exit(bad ? 1 : 0)
