import { seededHome } from "../seeded-home.ts"
/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, god, homeMod, setHomeUrl, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("question beside a save refused twice gets an answer-only turn and never closes without its answer", async c => {
  const homeBare = seededHome({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(homeBare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim()

  const owner = c.store.save("user", { id: "owner-refused-twice", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "QuestionSaveRefusedTwice", push: "alone" })
  const turnsA: { thread: string; message: string }[] = []

  // Case A: question + bad path (Turn 1), answer + another bad path (Turn 2), honest answer without save (Turn 3).
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turnsA.push({ thread: t.thread, message: t.message })
      if (turnsA.length === 1) {
        return json({
          reply: "We deploy on Tuesdays and Thursdays. Saved in docs/release.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "docs/release.md", text: "Tag and deploy.\n", why: "Save release guide" }],
        })
      }
      if (turnsA.length === 2) {
        return json({
          reply: "We deploy on Tuesdays and Thursdays. Saved in notes/release.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "notes/release.md", text: "Tag and deploy.\n", why: "Save release guide" }],
        })
      }
      return json({
        reply: "We deploy on Tuesdays and Thursdays. I could not save the release guide to the folder.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const noteA = god.wish(p, { text: "Which days do we deploy? Also save our release guide.", by: owner.id })
  await c.waitUntil("question beside twice-refused save finishes", () =>
    c.store.get("message", noteA.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  need(turnsA.length === 3 && turnsA.every(t => t.thread === turnsA[0]!.thread), `Expected 3 turns in same thread, got ${turnsA.length}`)
  need(turnsA[2]!.message.includes("No more folder saves are allowed") && turnsA[2]!.message.includes('Do not include "save"'),
    `Turn 3 must ask only for the honest answer without saving:\n${turnsA[2]!.message}`)
  const doneNoteA = c.store.get("message", noteA.id)!
  need(doneNoteA.note === "done" && doneNoteA.became?.kind === "answer" && (doneNoteA.missed ?? 0) === 0,
    `Unexpected noteA state: ${JSON.stringify(doneNoteA)}`)
  const msgsA = c.store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(noteA.id))
  need(msgsA.some(m => m.id.startsWith(`reply-${noteA.id}-`) && m.text.includes("Tuesdays and Thursdays") && !m.text.includes("Saved in")),
    `Question beside twice-refused save must keep its honest answer in chat: ${JSON.stringify(msgsA.map(m => m.text))}`)
  need(msgsA.some(m => m.text.includes("Not saved (docs/release.md):")) && msgsA.some(m => m.text.includes("Not saved (notes/release.md):")),
    `Expected Not saved lines for refused paths: ${JSON.stringify(msgsA.map(m => m.text))}`)
  need(!msgsA.some(m => m.saved?.length), "No Message.saved may be set when saves were refused.")
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore, "Refused saves must leave bare repo untouched.")

  // Case B: even on the answer-only turn (Turn 3), God stubbornly tries to save again -> note must NOT be closed as answered without its answer!
  const pB = c.project({ name: "QuestionSaveRefusedThrice", push: "alone" })
  const turnsB: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      turnsB.push({ thread: t.thread, message: t.message })
      if (turnsB.length === 1) {
        return json({
          reply: "Staging uses port 8443. Saved in docs/a.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "docs/a.md", text: "Staging port 8443.\n", why: "Save a" }],
        })
      }
      if (turnsB.length === 2) {
        return json({
          reply: "Staging uses port 8443. Saved in docs/b.md.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          save: [{ file: "docs/b.md", text: "Staging port 8443.\n", why: "Save b" }],
        })
      }
      return json({
        reply: "Staging uses port 8443. Saved in skills/staging/SKILL.md.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
        save: [{ file: "skills/staging/SKILL.md", text: "---\nname: staging\ndescription: Staging.\n---\nPort 8443.\n", why: "Force save" }],
      })
    },
  }))

  const noteB = god.wish(pB, { text: "What port does staging use? Also save staging notes.", by: owner.id })
  // Drive Turn 1 start, Turn 1 read (-> Turn 2), Turn 2 read (-> Turn 3), Turn 3 read (final).
  for (let step = 0; step < 4; step++) await god.godStep(c.store.get("project", pB.id)!)
  need(turnsB.length === 3, `Expected 3 turns for Case B, got ${turnsB.length}`)
  const afterNoteB = c.store.get("message", noteB.id)!
  need(afterNoteB.note === "open" && (afterNoteB.missed ?? 0) === 1,
    `Note whose reply was stripped by a save on the answer-only turn must stay open (not closed as answered): ${JSON.stringify(afterNoteB)}`)
  const msgsB = c.store.all("message").filter(m => m.project === pB.id && m.from === "god" && m.id.includes(noteB.id))
  need(!msgsB.some(m => m.text.includes("Saved in")), `Stubborn save on answer-only turn must never post a Saved claim: ${JSON.stringify(msgsB.map(m => m.text))}`)
  need(gitCmd(["--git-dir", homeBare, "rev-parse", "main"]).trim() === headBefore && homeMod.status().pending === 0,
    "Answer-only turn must not allow saving even a valid path.")
  c.store.save("project", { ...c.store.get("project", pB.id)!, archived: Date.now(), reading: undefined })
})
