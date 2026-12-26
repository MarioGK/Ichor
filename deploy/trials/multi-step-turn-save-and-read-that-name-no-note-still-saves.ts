/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: save and read that name no note still saves immediately and completes read", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag with rel-YYYY.MM.DD.\n"
  const cacheSkill = "---\nname: cache-reset\ndescription: How we reset caches.\n---\nFlush Redis db 2.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-nonote", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsSaveReadNoNote", push: "alone" })
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        // Names NO note at all, yet includes both a good save and a read!
        return json({
          reply: "Checking release skill.",
          asks: false,
          notes: [],
          save: [{ file: "skills/cache-reset/SKILL.md", text: cacheSkill, why: "Save cache reset" }],
          read: ["skills/release/SKILL.md"],
        })
      }
      return json({
        reply: "Saved cache-reset and release skill uses rel-YYYY.MM.DD.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: "Save cache reset and tell me our release tag format.", by: owner.id })
  await c.waitUntil("save+read naming no note finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text.includes("rel-YYYY.MM.DD") && replyMsg.saved?.[0]?.path === "skills/cache-reset/SKILL.md",
    `Expected final reply with saved file from turn 1: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("unnamed-note save pushed", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(turns[1]!.message.includes("- Saved: skills/cache-reset/SKILL.md") && turns[1]!.message.includes("Tag with rel-YYYY.MM.DD."),
    `Turn 2 must include already-saved file and folder contents:\n${turns[1]!.message}`)
  need((c.store.get("message", note.id)?.missed ?? 0) === 0, "Note must not count as missed.")
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/cache-reset/SKILL.md"]) === cacheSkill, "Good save from turn naming no note missing from bare repo.")
})
