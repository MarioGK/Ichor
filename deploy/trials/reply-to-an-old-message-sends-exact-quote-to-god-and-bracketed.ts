/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, sharedMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("reply to an old message sends exact quote to God and bracketed quote to Leader", async c => {
  const p = c.project({ name: "OldReplyApp", push: "alone" })
  const now = Date.now()
  c.store.save("user", { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: now - 100_000 })
  const oldHead = "OLD_START_MARKER " + Array.from({ length: 220 }, (_, i) => `item${i}`).join(" ") + " OLD_END_MARKER"
  const oldMsg = c.store.save("message", {
    id: "600000000000000000000001", project: p.id, from: "you", by: "owner",
    text: oldHead, at: now - 90_000,
  })
  // Push 35 newer messages (including one earlier reply so chatOf carries a short hint) so oldMsg is outside chatOf's 30-message window.
  for (let i = 0; i < 35; i++) {
    c.store.save("message", {
      id: `6000000000000000000001${String(i).padStart(2, "0")}`, project: p.id, from: i % 2 === 0 ? "you" : "god",
      by: i % 2 === 0 ? "owner" : undefined, text: `Filler message ${i}`,
      ...(i === 34 ? { re: { message: "600000000000000000000133", project: p.id, from: "god" as const, text: "Filler message 33" } } : {}),
      at: now - 80_000 + i * 1000,
    })
  }

  const godPrompts: string[] = []
  let leaderPrompt = ""
  c.agent(byRole({
    god: [
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "Started a quest for that old item.", asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [{ title: "Resize old item", goal: "Make the referenced item larger", notes: [tag] }],
          steer: [],
        })
      },
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Follow-up answered.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [] })
      },
    ],
    leader: t => {
      leaderPrompt = t.message
      return json({
        summary: "Write resized.txt", hard: 1,
        tasks: [{ n: 1, title: "Resize", brief: "Write resized.txt", role: "builder", done_means: "resized.txt exists", files: ["resized.txt"], after: [] }],
        tests: ["resized.txt exists"], ask: false,
      })
    },
    builder: t => { t.write("resized.txt", "bigger\n"); t.ship("Resize"); return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "bigger" }] }) },
    check: passCheck,
    judge: json({ passed: true, built: "Resized the item.", evidence: ["resized.txt ok"], problems: [] }),
  }))

  const re = sharedMod.resolveReply({ id: "owner", owner: true, session: "" }, { message: oldMsg.id }, p.id)!
  const note1 = god.wish(p, { id: "600000000000000000000002", text: "Make this one bigger.", by: "owner", re })
  await c.waitUntil("first reply note creates quest", () => c.store.get("message", note1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const q = c.store.all("quest").find(x => x.project === p.id && x.title === "Resize old item")!
  need(q, "Expected quest created from reply to old message.")
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)

  // Follow-up turn on the same God thread (`prompts.godOn`) must ALSO include the quoted block!
  const note2 = god.wish(c.store.get("project", p.id)!, { id: "600000000000000000000003", text: "Was that the right one?", by: "owner", re })
  await c.waitUntil("follow-up reply turn finishes", () => c.store.get("message", note2.id)?.note === "done" && godPrompts.length === 2)

  for (const [label, prompt] of [["god", godPrompts[0]!], ["godOn", godPrompts[1]!]] as const) {
    need(prompt.includes("quoted, not a new wish"), `${label}: missing quoted marker.\n${prompt}`)
    need(prompt.includes("OLD_START_MARKER") && prompt.includes("[...]") && prompt.includes("OLD_END_MARKER"),
      `${label}: expected exact() head + [...] + tail of old message.\n${prompt}`)
  }
  need(godPrompts[0]!.includes('(re You: "Filler message 33"): Filler message 34'),
    `chatOf in new God thread must include short reply hint.\n${godPrompts[0]}`)
  need(leaderPrompt.includes("Make this one bigger.") && leaderPrompt.includes("[In reply to Mario:") && leaderPrompt.includes("OLD_START_MARKER") && leaderPrompt.includes("OLD_END_MARKER"),
    `Leader must receive person's exact words plus bracketed quotation.\n${leaderPrompt}`)
})
