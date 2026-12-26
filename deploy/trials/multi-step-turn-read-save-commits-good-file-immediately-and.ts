/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: read + save commits good file immediately and answers from folder", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag with rel-YYYY.MM.DD and sign with GPG.\n"
  const cacheSkill = "---\nname: cache-reset\ndescription: How we reset caches.\n---\nDrain workers and flush Redis db 2.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-read-save", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsReadSave", push: "alone" })
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Saving cache reset and opening release skill.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "skills/cache-reset/SKILL.md", text: cacheSkill, why: "Save cache reset skill" }],
          read: ["skills/release/SKILL.md"],
        })
      }
      return json({
        reply: "Saved cache-reset in skills/cache-reset/SKILL.md. For tags, use rel-YYYY.MM.DD and sign with GPG.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: "Remember how we reset caches: drain workers and flush Redis db 2. Also, what does our release skill say about tags?", by: owner.id })
  await c.waitUntil("read + save finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text.includes("rel-YYYY.MM.DD") && !replyMsg.text.includes("opening release skill"),
    `Expected final reply with skill answer: ${JSON.stringify(replyMsg)}`)
  need(replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "skills/cache-reset/SKILL.md",
    `Final reply must carry saved file from turn 1: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("cache-reset skill pushed", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(turns[1]!.message.includes("Already done (do not repeat these):") && turns[1]!.message.includes("- Saved: skills/cache-reset/SKILL.md"),
    `Turn 2 must report already-saved file:\n${turns[1]!.message}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/cache-reset/SKILL.md"]) === cacheSkill, "cache-reset skill missing from bare repo.")
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/release/SKILL.md"]) === releaseSkill, "release skill must stay unchanged in bare repo.")
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.length === 1 && !godMsgs.some(m => m.text.includes("Not saved")),
    `Expected only the final reply and no Not saved lines: ${JSON.stringify(godMsgs.map(m => m.text))}`)
})
