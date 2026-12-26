import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: read + answer holds back in-between reply and posts final answer", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag with rel-YYYY.MM.DD and sign with GPG.\n"
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-ms-read-ans", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsReadAnswer", push: "alone" })
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({ reply: "I'm opening the release skill.", asks: false, notes: [{ id: tag, became: "answer" }], read: ["skills/release/SKILL.md"] })
      }
      return json({ reply: "Use rel-YYYY.MM.DD and sign with GPG.", asks: false, notes: [{ id: tag, became: "answer" }] })
    },
  }))

  const note = god.wish(p, { text: "What does our release skill say about tags?", by: owner.id })
  await c.waitUntil("read + answer finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(turns[1]!.message.includes("Tag with rel-YYYY.MM.DD and sign with GPG."), `Turn 2 missing skill contents:\n${turns[1]!.message}`)
  const finalNote = c.store.get("message", note.id)!
  need(finalNote.note === "done" && finalNote.became?.kind === "answer" && (finalNote.missed ?? 0) === 0, `Unexpected note state: ${JSON.stringify(finalNote)}`)
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.length === 1 && godMsgs[0]!.text === "Use rel-YYYY.MM.DD and sign with GPG.",
    `In-between reply must not stand in chat; got ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Read-only turn must not commit to bare repo.")
})
