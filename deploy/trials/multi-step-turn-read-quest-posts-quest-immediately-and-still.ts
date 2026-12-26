import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: read + quest posts quest immediately and still answers from folder", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag with rel-YYYY.MM.DD and sign with GPG.\n"
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-ms-read-quest", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsReadQuest", push: "alone" })
  let questCountAtTurn2 = -1
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Posted quest and opening release skill.",
          asks: false,
          notes: [{ id: tag, became: "quest" }],
          quests: [{ title: "Add /healthz endpoint", goal: "GET /healthz returns 200 OK.", notes: [tag] }],
          read: ["skills/release/SKILL.md"],
        })
      }
      questCountAtTurn2 = c.store.all("quest").filter(q => q.project === p.id).length
      return json({
        reply: "Posted quest 1 for /healthz. For tags, use rel-YYYY.MM.DD and sign with GPG.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
    leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
  }))

  const note = god.wish(p, { text: "Add a /healthz endpoint, and what does our release skill say about tags?", by: owner.id })
  await c.waitUntil("read + quest finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(questCountAtTurn2 === 1, `Quest must be posted immediately on turn 1 before turn 2; saw ${questCountAtTurn2}`)
  const questsNow = c.store.all("quest").filter(q => q.project === p.id)
  need(questsNow.length === 1 && questsNow[0]!.title === "Add /healthz endpoint", `Expected exactly 1 quest, got ${JSON.stringify(questsNow.map(q => q.title))}`)
  need(turns[1]!.message.includes("Already done (do not repeat these):") && turns[1]!.message.includes(`Quest ${questsNow[0]!.n}: Add /healthz endpoint`),
    `Turn 2 must list already-posted quest:\n${turns[1]!.message}`)
  const finalNote = c.store.get("message", note.id)!
  need(finalNote.note === "done" && finalNote.became?.kind === "quest" && finalNote.became.quest === questsNow[0]!.id,
    `Note must keep became=quest pointing to quest 1: ${JSON.stringify(finalNote)}`)
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(godMsgs.length === 1 && godMsgs[0]!.text.includes("rel-YYYY.MM.DD") && !godMsgs[0]!.text.includes("opening release skill"),
    `Expected only final reply with skill answer in chat: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Read + quest must not write bare home repo.")
})
