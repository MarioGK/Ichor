/** Silent-god conversation recovery trials for src/god.ts (Q202 Task 3). */
import { rmSync, writeFileSync } from "node:fs"
import * as god from "../../src/god.ts"
import * as store from "../../src/store.ts"
import { t3Home } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import type { Trial } from "../trial.ts"

const threadFile = (id: string) => `${t3Home}/threads/${id}.json`
const sendErrFile = (id: string) => `${t3Home}/threads/${id}.json.send-error`
const tagsOf = (msg: string) => [...msg.matchAll(/^\[([a-z0-9]{6})\] /gm)].map(m => m[1]!)
const PLAIN_RE = /t3\s*code|t3\.codes|t3code:\/\/|\bthread\b/i

export default async (t: Trial) => {
  const { scenario, json } = t

  await scenario("silent god conversation: missing God thread is replaced and temporary failure keeps same identity", async c => {
    const origRetry = { ...god.retryTiming }
    god.retryTiming.baseMs = 20
    god.retryTiming.maxMs = 40
    try {
      const p = c.project({ push: "alone" })
      const threads: string[] = []
      c.agent(turn => {
        threads.push(turn.thread)
        const tags = tagsOf(turn.message)
        return json({
          reply: `Reply ${threads.length}`,
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      })

      // Turn 1 establishes God thread T1.
      const n1 = god.wish(p, { text: "First note" })
      await c.waitUntil("turn 1 done", () => store.get("message", n1.id)?.note === "done")
      const t1 = store.get("project", p.id)!.god!.thread
      need(!!t1, "Expected initial God thread.")

      // Temporary misleading send failure when reusing idle God keeps the SAME identity.
      writeFileSync(sendErrFile(t1), JSON.stringify({ left: 1, msg: "connection reset by peer: file was not found" }))
      const n2 = god.wish(p, { text: "Second note temporary" })
      await god.godStep(store.get("project", p.id)!)
      need(store.get("project", p.id)!.god?.thread === t1, "Temporary send failure must keep the same God thread.")
      need(store.get("message", n2.id)?.note === "open", "Note 2 must stay open across temporary failure.")
      await Bun.sleep(60)
      await c.waitUntil("turn 2 done on same thread", () => store.get("message", n2.id)?.note === "done")
      need(store.get("project", p.id)!.god?.thread === t1, "Retried note 2 must complete on the same God thread.")

      // Confirmed missing God thread IS replaced with a fresh run.
      rmSync(threadFile(t1), { force: true })
      const n3 = god.wish(p, { text: "Third note after gone" })
      await c.waitUntil("turn 3 done on replacement thread", () => store.get("message", n3.id)?.note === "done")
      const t2 = store.get("project", p.id)!.god!.thread
      need(t2 && t2 !== t1, `Missing God thread must be replaced (t1=${t1}, t2=${t2}).`)

      const godMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god")
      for (const m of godMsgs) need(!PLAIN_RE.test(m.text), `God message leaked provider/thread wording: ${m.text}`)
    } finally {
      Object.assign(god.retryTiming, origRetry)
    }
  })

  await scenario("silent god conversation: temporary follow-up retries on same agent without repeating actions", async c => {
    const origRetry = { ...god.retryTiming }
    god.retryTiming.baseMs = 20
    god.retryTiming.maxMs = 40
    try {
      const p = c.project({ push: "alone" })
      let turnCount = 0
      const threads: string[] = []
      c.agent(turn => {
        if (!turn.title.startsWith("[GOD]")) return json({ summary: "Ignored quest agent", hard: 1, tasks: [], tests: [], ask: false })
        turnCount++
        threads.push(turn.thread)
        const tags = tagsOf(turn.message)
        if (turnCount === 1) {
          // Fail the upcoming follow-up send once with a misleading temporary error.
          writeFileSync(sendErrFile(turn.thread), JSON.stringify({ left: 1, msg: "ssh: timed out (file was not found)" }))
          return json({
            reply: "",
            quests: [{ title: "Posted once", goal: "g", notes: tags }],
            read: ["nonexistent-file.md"],
          })
        }
        return json({
          reply: "Follow-up finished cleanly.",
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      })

      const n1 = god.wish(p, { text: "Post quest and check file" })
      await god.godStep(store.get("project", p.id)!)
      await c.waitUntil("turn 1 posted quest and started follow-up retry", () => store.all("quest").filter(q => q.project === p.id).length === 1)
      const questsAfterFirst = store.all("quest").filter(q => q.project === p.id)
      need(questsAfterFirst.length === 1, `Expected 1 quest after turn 1, got ${questsAfterFirst.length}`)
      const t1 = store.get("project", p.id)!.god?.thread
      need(!!t1, "Follow-up retry must keep the same God thread.")

      await Bun.sleep(60)
      await c.waitUntil("follow-up completes on same thread", () => {
        const cur = store.get("project", p.id)!
        return !cur.reading?.length && !cur.god?.turn
      })
      need(store.get("project", p.id)!.god?.thread === t1, "Follow-up must finish on the same God thread.")
      need(threads.every(id => id === t1), `Expected all turns on ${t1}, saw ${JSON.stringify(threads)}`)
      need(store.all("quest").filter(q => q.project === p.id).length === 1, "Applied quest action must NOT repeat on retry.")
      need(store.get("message", n1.id)?.note === "done", "Note should complete after follow-up retry.")
    } finally {
      Object.assign(god.retryTiming, origRetry)
    }
  })

  await scenario("silent god conversation: removed server preserves pending work on healthy server", async c => {
    const p = c.project({ push: "alone" })
    let turnCount = 0
    const threads: string[] = []
    c.agent(turn => {
      if (!turn.title.startsWith("[GOD]")) return json({ summary: "Ignored quest agent", hard: 1, tasks: [], tests: [], ask: false })
      turnCount++
      threads.push(turn.thread)
      const tags = tagsOf(turn.message)
      if (turnCount === 1) {
        return json({
          reply: "",
          quests: [{ title: "Survives server removal", goal: "g", notes: tags }],
          read: ["notes.md"],
        })
      }
      return json({
        reply: "Continued on healthy server.",
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    })

    const n1 = god.wish(p, { text: "Do work across server removal" })
    await c.waitUntil("turn 1 started and queued follow-up", () => {
      const cur = store.get("project", p.id)!
      return !!cur.god && (!!cur.god.turn || !!cur.reading?.length)
    })
    const firstRun = store.get("project", p.id)!.god!
    const removedSrv = store.get("server", firstRun.server)!
    store.remove("server", firstRun.server)
    try {
      await c.waitUntil("carried turn finishes on healthy server", () => {
        const cur = store.get("project", p.id)!
        return cur.god?.thread !== firstRun.thread && !cur.reading?.length && !cur.god?.turn
      }, 60_000)
      need(store.all("quest").filter(q => q.project === p.id).length === 1, "Quest must not repeat after server removal.")
      const godMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god")
      for (const m of godMsgs) need(!PLAIN_RE.test(m.text), `God message leaked provider/thread wording: ${m.text}`)
      need(store.get("message", n1.id)?.note === "done", "Note should complete on healthy server.")
    } finally {
      store.save("server", removedSrv)
    }
  })
}
