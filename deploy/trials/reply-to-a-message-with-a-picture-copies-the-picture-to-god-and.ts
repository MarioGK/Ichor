/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, mediaMod, sharedMod, scenario, passCheck, TINY_PNG } from "../trial-kit.ts"

await scenario("reply to a message with a picture copies the picture to God and Leader", async c => {
  const p = c.project({ name: "PicReplyApp", push: "alone" })
  const now = Date.now()
  c.store.save("user", { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: now - 50_000 })
  const origPic = await mediaMod.keep(TINY_PNG, { name: "hero-mockup.png", by: "owner", project: p.id, type: "image/png" })
  const ownPic = await mediaMod.keep(TINY_PNG, { name: "note-extra.png", by: "owner", project: p.id, type: "image/png" })
  const picMsg = c.store.save("message", {
    id: "610000000000000000000001", project: p.id, from: "you", by: "owner",
    text: "Here is the banner design.", media: [origPic.id], at: now - 40_000,
  })

  let godPrompt = ""
  let leaderPrompt = ""
  c.agent(byRole({
    god: t => {
      godPrompt = t.message
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({
        reply: "Posting quest with the picture.", asks: false,
        notes: [{ id: tag, became: "quest" }],
        quests: [{ title: "Enlarge mockup", goal: "Make the mockup bigger", notes: [tag] }],
        steer: [],
      })
    },
    leader: t => {
      leaderPrompt = t.message
      return json({
        summary: "Write pic.txt", hard: 1,
        tasks: [{ n: 1, title: "Update", brief: "Write pic.txt", role: "builder", done_means: "pic.txt exists", files: ["pic.txt"], after: [] }],
        tests: ["pic.txt exists"], ask: false,
      })
    },
    builder: t => { t.write("pic.txt", "ok\n"); t.ship("Update"); return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "ok" }] }) },
    check: passCheck,
    judge: json({ passed: true, built: "Enlarged the mockup.", evidence: ["pic.txt ok"], problems: [] }),
  }))

  const re = sharedMod.resolveReply({ id: "owner", owner: true, session: "" }, { message: picMsg.id }, p.id)!
  need(re.files === 1, `Expected re.files === 1, got ${JSON.stringify(re)}`)
  const note = god.wish(p, { id: "610000000000000000000002", text: "Make this one bigger.", by: "owner", media: [ownPic.id], re })
  await c.waitUntil("pic reply quest created", () => c.store.get("message", note.id)?.note === "done")
  const q = c.store.all("quest").find(x => x.project === p.id && x.title === "Enlarge mockup")!
  need(q, "Expected quest created from picture reply.")
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)

  need(godPrompt.includes("Quoted files: hero-mockup.png"), `God prompt must name original file.\n${godPrompt}`)
  const ownIdx = godPrompt.indexOf("note-extra.png")
  const origIdx = godPrompt.indexOf("hero-mockup.png", godPrompt.indexOf("Files sent with the notes:"))
  need(ownIdx > 0 && origIdx > 0 && ownIdx < origIdx, `Own file must be brought before original file.\n${godPrompt}`)
  need(q.media?.includes(ownPic.id) && q.media?.includes(origPic.id), `Quest must carry both own and original media: ${JSON.stringify(q.media)}`)
  need(leaderPrompt.includes("hero-mockup.png"), `Leader must receive original picture file.\n${leaderPrompt}`)
})
