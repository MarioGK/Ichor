/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("refused save with secret key then saved cleanly at the same path clears Not saved line", async c => {
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-secret-fixed", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "SecretThenCleanSamePath", push: "alone" })
  const secretVal = ["sk", "live", "DeploySecretFixedOnRetry123456"].join("_")
  const cleanDeploySkill = "---\nname: deploy\ndescription: How we deploy.\n---\nRun checks and read $DEPLOY_KEY from env.\n"
  const turns: { thread: string; message: string }[] = []

  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turns.push({ thread: t.thread, message: t.message })
      if (turns.length === 1) {
        return json({
          reply: "Saved in skills/deploy/SKILL.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [
            { file: "skills/deploy/SKILL.md", text: `---\nname: deploy\ndescription: How we deploy.\n---\nUse key ${secretVal}.\n`, why: "Save deploy skill" },
          ],
        })
      }
      // Turn 2 saves the exact same path cleanly without the key.
      return json({
        reply: "Saved in skills/deploy/SKILL.md without the key.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [
          { file: "skills/deploy/SKILL.md", text: cleanDeploySkill, why: "Save deploy skill without secret" },
        ],
      })
    },
  }))

  const note = god.wish(p, { text: `Save our deploy steps in skills/deploy/SKILL.md (key ${secretVal}).`, by: owner.id })
  await c.waitUntil("secret then clean same path finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text === "Saved in skills/deploy/SKILL.md without the key." && replyMsg.saved?.length === 1 && replyMsg.saved[0]!.path === "skills/deploy/SKILL.md",
    `Expected reply with skills/deploy/SKILL.md saved: ${JSON.stringify(replyMsg)}`)
  await c.waitUntil("clean deploy skill pushed", () =>
    homeMod.status().pending === 0 && c.store.get("message", replyMsg.id)?.saved?.[0]?.pushed === true)

  need(turns.length === 2 && turns[1]!.thread === turns[0]!.thread, `Expected 2 turns in same thread, got ${turns.length}`)
  need(gitCmd(["--git-dir", homeBare, "show", "main:skills/deploy/SKILL.md"]) === cleanDeploySkill,
    "Clean skills/deploy/SKILL.md missing from bare repo.")
  const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
  need(godMsgs.length === 1 && !godMsgs.some(m => m.text.includes("Not saved")),
    `Resolved secret refusal must show no Not saved line: ${JSON.stringify(godMsgs.map(m => m.text))}`)
  need(!godMsgs.some(m => m.text.includes(secretVal)) && !turns.some(t => t.message.includes(secretVal)),
    "Secret key must never appear in chat or prompts.")
})
