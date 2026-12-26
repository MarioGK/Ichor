/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync } from "node:fs"
import { need } from "../trial-root.ts"
import { t3Home, gitCmd, god, models, homeMod, freshLoad, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: turn 2 failure (limit hit, no JSON, lost server, gone thread) keeps work and answers for answer and quest notes", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD and sign with GPG.\n"
  const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"
  const modes = ["limit", "no-json", "lost-server", "gone-thread"] as const
  const kinds = ["answer", "quest"] as const

  for (const mode of modes) {
    for (const kind of kinds) {
      const label = `${mode}/${kind}`
      const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
      setHomeUrl(homeBare)
      await homeMod.refresh()

      const owner = c.store.save("user", { id: `owner-t2f-${mode}-${kind}`, name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
      const p = c.project({
        name: `T2Fail_${mode}_${kind}`,
        push: "alone",
        fallback: "auto",
        allowed: { god: [fallbackModel] },
      })
      const harbor = c.project({ name: `T2Harbor_${mode}_${kind}`, push: "alone", fallback: "auto", allowed: { god: [fallbackModel] } })
      const turns: { thread: string; model: string; message: string }[] = []
      let removedServer = ""

      const sharedTurn1 = (tag: string) => ({
        ...(kind === "quest" ? { quests: [{ title: "Add /healthz endpoint", goal: "GET /healthz returns 200 OK.", notes: [tag] }] } : {}),
        tell: [{ god: harbor.name, text: "Invoices add tax_amount." }],
        save: [
          { file: "god/INSTRUCTIONS.md", add: "Always include units.\n", why: "Add units rule" },
          { file: "docs/bad.md", text: "Bad path note.\n", why: "Save bad path" },
        ],
      })

      c.agent(byRole({
        god: t => {
          const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
          if (t.title.includes(harbor.name)) {
            return json({ reply: "Noted.", asks: false, notes: [{ id: tag, became: "answer" }] })
          }
          turns.push({ thread: t.thread, model: t.model, message: t.message })
          if (turns.length === 1) {
            return json({
              reply: "Starting work and opening release skill.",
              asks: false,
              notes: [{ id: tag, became: kind }],
              ...sharedTurn1(tag),
              read: ["skills/release/SKILL.md"],
            })
          }
          if (turns.length === 2) {
            if (mode === "limit") return { status: "failed", text: "", error: "You hit your usage limit" }
            if (mode === "no-json") return "Release tags use rel-YYYY.MM.DD, sorry no JSON block."
            // lost-server / gone-thread: keep turn running so we can drop the server or delete the thread file before reading().
            return { status: "running", text: "" }
          }
          // Turn 3 (retry of failed Turn 2): intentionally repeat tell, append, and quest to prove Ichor's guard blocks duplicates,
          // omit docs/bad.md so Turn 1's refusal comes out once at the end, and answer the question from the release skill.
          return json({
            reply: "Release tags use rel-YYYY.MM.DD and sign with GPG.",
            asks: false,
            notes: [{ id: tag, became: kind }],
            ...(kind === "quest" ? { quests: [{ title: "Add /healthz endpoint", goal: "GET /healthz returns 200 OK.", notes: [tag] }] } : {}),
            tell: [{ god: harbor.name, text: "Invoices add tax_amount." }],
            save: [{ file: "god/INSTRUCTIONS.md", add: "Always include units.\n", why: "Add units rule" }],
          })
        },
        leader: json({ summary: "Pause.", hard: 1, tasks: [{ n: 1, title: "t", brief: "b", role: "builder", done_means: "d", files: ["a.ts"], after: [] }], tests: ["t"], ask: true }),
      }))

      try {
        const noteText = kind === "quest"
          ? `Add a /healthz endpoint, tell ${harbor.name} about tax_amount, append a units rule to god/INSTRUCTIONS.md, save docs/bad.md, and what does our release skill say about tags?`
          : `Tell ${harbor.name} about tax_amount, append a units rule to god/INSTRUCTIONS.md, save docs/bad.md, and what does our release skill say about tags?`
        const note = god.wish(p, { text: noteText, by: owner.id })

        const turnCount = () => turns.length
        // Step 1: start Turn 1.
        await god.godStep(c.store.get("project", p.id)!)
        // Step 2: read Turn 1 -> apply tell + append + bad path + read -> send Turn 2 follow-up.
        await god.godStep(c.store.get("project", p.id)!)
        need(turnCount() === 2, `${label}: expected Turn 2 sent, saw ${turnCount()} turns`)

        const runBeforeFail = c.store.get("project", p.id)!.god!
        if (mode === "lost-server") {
          removedServer = runBeforeFail.server
          c.store.remove("server", removedServer)
        } else if (mode === "gone-thread") {
          rmSync(`${t3Home}/threads/${runBeforeFail.thread}.json`, { force: true })
        }

        // Step 3: read failed Turn 2 -> must preserve carried turn state without flushing prematurely.
        await god.godStep(c.store.get("project", p.id)!)
        const afterFail = c.store.get("project", p.id)!
        const carried = afterFail.turns?.owner
        need(!!carried && carried.reads === 1 && carried.saveRetries === 1 && (carried.done.tell?.length ?? 0) === 1
          && (carried.done.saved?.length ?? 0) === 1 && carried.refused.length === 1,
          `${label}: Turn 2 failure must keep carried turn (reads=1, saveRetries=1, done, refused), got: ${JSON.stringify(afterFail.turns)}`)
        need(!c.store.all("message").some(m => m.project === p.id && m.id.startsWith("save-refused-")),
          `${label}: Not saved notice must wait until the end or give-up, not fire on retry.`)

        if (removedServer) {
          await god.godStep(afterFail)
          need(turnCount() === 2, "A worker took the retry while beta was missing.")
          c.store.save("server", { id: removedServer, ssh: null, on: true, only: "gods", load: freshLoad() })
        }
        // Step 4: start Turn 3 retry carrying Already done, Not saved, and folder contents.
        await god.godStep(c.store.get("project", p.id)!)
        // Step 5: read Turn 3 retry -> completes cleanly.
        await god.godStep(c.store.get("project", p.id)!)
        need(turnCount() === 3, `${label}: expected 3 turns total, got ${turnCount()}`)

        // Verify Turn 3 prompt carried Already done, Not saved, and read contents (and used fallback model / new server / new thread).
        const t3 = turns[2]!
        need(t3.message.includes("Already done (do not repeat these):") && t3.message.includes("- Saved: god/INSTRUCTIONS.md") && t3.message.includes(`- Told ${harbor.name}:`),
          `${label}: Turn 3 missing Already done items:\n${t3.message}`)
        if (kind === "quest") {
          need(t3.message.includes("- Quest ") && t3.message.includes("Add /healthz endpoint"),
            `${label}: Turn 3 missing already-done quest:\n${t3.message}`)
        }
        need(t3.message.includes("Not saved:") && t3.message.includes("docs/bad.md"),
          `${label}: Turn 3 missing Not saved refusal:\n${t3.message}`)
        need(t3.message.includes("Tag rel-YYYY.MM.DD and sign with GPG."),
          `${label}: Turn 3 missing release skill contents:\n${t3.message}`)
        if (mode === "limit") need(t3.model === fallbackModel, `${label}: expected fallback model ${fallbackModel}, got ${t3.model}`)
        if (mode === "gone-thread") need(t3.thread !== turns[0]!.thread, `${label}: expected new thread after gone thread`)
        if (mode === "lost-server") need(c.store.get("project", p.id)?.god?.server === removedServer, `${label}: expected retry on beta after recovery`)

        // Verify note state and cleared carried turn.
        const finalProj = c.store.get("project", p.id)!
        need(!finalProj.reading?.length && !finalProj.turns && !!finalProj.god?.ended,
          `${label}: expected finished turn with cleared reading and turns: ${JSON.stringify({ reading: finalProj.reading, turns: finalProj.turns, god: finalProj.god })}`)
        const finalNote = c.store.get("message", note.id)!
        need(finalNote.note === "done" && finalNote.became?.kind === kind,
          `${label}: expected note done with became=${kind}, got ${JSON.stringify(finalNote)}`)

        // Verify quest count.
        const pQuests = c.store.all("quest").filter(q => q.project === p.id)
        need(pQuests.length === (kind === "quest" ? 1 : 0),
          `${label}: expected ${kind === "quest" ? 1 : 0} quest(s), got ${pQuests.length}`)

        // Verify Harbor received EXACTLY ONE message, and let Harbor finish reading it.
        const harborMsgs = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id)
        need(harborMsgs.length === 1, `${label}: expected 1 message to Harbor, got ${harborMsgs.length}`)
        await c.waitUntil(`${label} Harbor finishes`, () =>
          c.store.get("message", harborMsgs[0]!.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)

        // Verify chat words: one reply with answer + saved, one Not saved line, one To Harbor line, no in-between reply.
        const godMsgs = c.store.all("message").filter(m => m.project === p.id && m.from === "god")
        const replies = godMsgs.filter(m => m.id.startsWith(`reply-${note.id}-`))
        need(replies.length === 1 && replies[0]!.text.includes("rel-YYYY.MM.DD") && replies[0]!.text.includes("GPG"),
          `${label}: expected 1 final reply answering the question, got ${JSON.stringify(replies)}`)
        need(replies[0]!.saved?.length === 1 && replies[0]!.saved[0]!.path === "god/INSTRUCTIONS.md",
          `${label}: expected reply.saved with 1 god/INSTRUCTIONS.md entry, got ${JSON.stringify(replies[0]!.saved)}`)
        need(!godMsgs.some(m => m.text.includes("opening release skill")),
          `${label}: in-between reply leaked to chat: ${JSON.stringify(godMsgs.map(m => m.text))}`)
        const notSavedMsgs = godMsgs.filter(m => m.text.includes("Not saved (docs/bad.md):"))
        need(notSavedMsgs.length === 1, `${label}: expected exactly 1 Not saved line for docs/bad.md, got ${JSON.stringify(godMsgs.map(m => m.text))}`)
        const tellChatMsgs = godMsgs.filter(m => m.text.includes(`To ${harbor.name}:`))
        need(tellChatMsgs.length === 1, `${label}: expected exactly 1 To Harbor line, got ${tellChatMsgs.length}`)

        // Verify bare repository: exactly ONE appended line in god/INSTRUCTIONS.md, and docs/bad.md absent.
        await c.waitUntil(`${label} save pushed`, () =>
          homeMod.status().pending === 0 && c.store.get("message", replies[0]!.id)?.saved?.[0]?.pushed === true)
        const instText = gitCmd(["--git-dir", homeBare, "show", "main:god/INSTRUCTIONS.md"])
        need(instText === "Be visual.\nAlways include units.\n",
          `${label}: god/INSTRUCTIONS.md must have exactly one appended line:\n${JSON.stringify(instText)}`)
        let badExists = false
        try { gitCmd(["--git-dir", homeBare, "show", "main:docs/bad.md"]); badExists = true } catch {}
        need(!badExists, `${label}: docs/bad.md must not exist in bare repo`)
      } finally {
        models.clearLimits()
        if (removedServer && !c.store.get("server", removedServer)) {
          c.store.save("server", { id: removedServer, ssh: null, on: true, only: "gods" })
          c.store.show("server", { id: removedServer, ssh: null, on: true, only: "gods", load: freshLoad() })
        }
        c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined, turns: undefined })
        c.store.save("project", { ...c.store.get("project", harbor.id)!, archived: Date.now(), reading: undefined, turns: undefined })
      }
    }
  }
})
