/** An Angel looked at one line for twelve minutes (26 December 2026). Now it is asked for what it has seen, in the same thread. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"
import { HOUR } from "../../src/clock.ts"

await scenario("small quest has a short look: after its time the Angel says what it has seen", async c => {
  const p = c.project({ push: "alone" }, { "copy.txt": "Hello world\n" }), was = HOUR.look, looks: { thread: string; message: string }[] = []
  HOUR.look = 5_000
  c.agent(byRole({
    builder: t => { t.write("copy.txt", "Hello Ichor\n"); t.ship("Change the word"); return json({ done: true, small: true, result: "Changed.", summary: "Changed.", proof: [], shots: [] }) },
    judge: t => {
      looks.push({ thread: t.thread, message: t.message })
      if (looks.length === 1) return { status: "running", text: "" }
      return json({ passed: true, small: true, built: "The word is changed.", look: "", evidence: ["the diff"], asked: [{ of: 1, what: "Change the word", there: true, saw: "Hello Ichor" }], findings: [{ text: "Not looked at in light mode", stops: "later", was: 0 }], shots: [] })
    },
  }))
  try {
    const q = c.post(p, { title: "Change the word", goal: "Change world to Ichor in copy.txt", small: true })
    const done = await c.waitFor(q.id, x => x.state === "delivered")
    need(looks.length === 2 && looks[1]!.thread === looks[0]!.thread && looks[1]!.message.includes("three minutes are over"), `The same Angel is asked once: ${JSON.stringify(looks.map(l => [l.thread, l.message.slice(0, 60)]))}`)
    need(done.small && done.round === 1 && done.findings?.[0]?.weight === "later", `What it did not see is no fault: ${JSON.stringify(done.findings)}`)
  } finally { HOUR.look = was }
})
