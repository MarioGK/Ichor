/** How long things take from Ichor to the pages, with an owner and a member at once. Loose limits: the check runs beside many others. */
import { partOf, startLive } from "../live-kit.ts"
const x = await startLive()
if (!x) { console.log("SKIPPED: there is no Python here, so nothing can be heard on this machine."); process.exit(0) }
let bad = 0
const at = (l: number[], p: number) => [...l].sort((a, b) => a - b)[Math.min(l.length - 1, Math.floor(l.length * p))]!
const need = (what: string, l: number[], most: number) => { const p = at(l, 0.95), ok = p <= most; if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${what}: median ${at(l, 0.5).toFixed(0)} ms, 19 of 20 within ${p.toFixed(0)} ms (limit ${most} ms)`) }
try {
  const pages = [x.socket("owner"), x.socket("mem"), ...Array.from({ length: 8 }, (_, n) => x.socket(n % 2 ? "mem" : "owner"))]
  await Promise.all(pages.map(p => p.until("the start", m => m.hello)))

  // The God writes, and everybody sees it.
  let words = "The pier"
  x.write(partOf(words))
  await Promise.all(pages.map(p => p.until("the first words", m => m.saying, 30_000)))
  const said: number[] = []
  for (let n = 0; n < 20; n++) {
    words += ` stands${n} well`
    const t = performance.now()
    x.write(partOf(words))
    for (const p of pages) said.push((await p.until(`words ${n}`, m => m.saying?.text?.includes(`stands${n}`))).at - t)
  }
  need("The God writes, all ten pages of both users have it", said, 1_000)

  // One writes in the chat, the others have it.
  const sent: number[] = [], own: number[] = []
  for (let n = 0; n < 20; n++) {
    const id = Date.now().toString(16).padStart(12, "0") + String(n).padStart(12, "0"), t = performance.now()
    pages[n % 2]!.send("say", { id, project: "harbor", text: `Note ${n}`, media: [] })
    for (const p of pages) { const got = (await p.until(`message ${n}`, m => m.kind === "message" && m.doc?.id === id)).at - t; (p === pages[n % 2] ? own : sent).push(got) }
  }
  need("A message of one is on the pages of the others", sent, 500)

  // A page that was away.
  const back: number[] = []
  for (let n = 0; n < 8; n++) { const t = performance.now(), p = x.socket(n % 2 ? "mem" : "owner"); await p.until("the start", m => m.hello); back.push((await p.until("the words", m => m.saying)).at - t); p.close() }
  need("A page that comes back has everything, also what is being said", back, 2_000)
} catch (e) { console.error(e); bad++ } finally { await x.close() }
console.log(bad ? `FAIL: ${bad} wrong` : "Everything is fast enough.")
process.exit(bad ? 1 : 0)
