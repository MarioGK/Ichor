/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, prompts, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("God reads from the folder and then answers, and stops after two read turns", async c => {
  const p = c.project({ name: "PlanReader", push: "alone" })
  const ws = homeMod.workspaceFolder(p)
  const homeBare = makeBareRepo({
    "god/INSTRUCTIONS.md": "Be visual.\n",
    [`plans/${ws}/1-billing.md`]: "# Quest 1: Billing export\n\n## What was built\nExported invoices to CSV with tax_amount.\n",
    "skills/audit/SKILL.md": "---\nname: audit\ndescription: Audit logs checklist.\n---\nCheck pagination and rate limits.\n",
    [`plans/${ws}/2-huge.md`]: "# Huge plan\n" + "line of details for testing the 20k cap\n".repeat(700),
  })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const seen: { thread: string; turn: number; message: string }[] = []
  c.agent(byRole({
    god: [
      // Note 1, turn 1: ask to read plans/<ws> and skills/audit/SKILL.md, leaving note open.
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        return json({ reply: "", read: [`plans/${ws}`, "skills/audit/SKILL.md"], notes: [] })
      },
      // Note 1, turn 2: receives folder contents (<= 20,000 chars) in the same thread and answers.
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Quest 1 exported invoices to CSV with tax_amount.", asks: false, notes: [{ id: tag, became: "answer" }] })
      },
      // Note 2 (from a routine): can read once and answer.
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        return json({ reply: "", read: ["skills/audit/SKILL.md"], notes: [] })
      },
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Audit skill says check pagination and rate limits.", asks: false, notes: [{ id: tag, became: "answer" }] })
      },
      // Note 3: asks to read 4 times -> 2 granted read turns, 3rd tells God reads are used up, 4th emits plain line + miss and next turn resends full prompt!
      t => { seen.push({ thread: t.thread, turn: t.turn, message: t.message }); return json({ reply: "", read: ["god/INSTRUCTIONS.md"], notes: [] }) },
      t => { seen.push({ thread: t.thread, turn: t.turn, message: t.message }); return json({ reply: "", read: ["skills/audit/SKILL.md"], notes: [] }) },
      t => { seen.push({ thread: t.thread, turn: t.turn, message: t.message }); return json({ reply: "", read: ["god/INSTRUCTIONS.md"], notes: [] }) },
      t => { seen.push({ thread: t.thread, turn: t.turn, message: t.message }); return json({ reply: "", read: ["skills/audit/SKILL.md"], notes: [] }) },
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Answered after miss.", asks: false, notes: [{ id: tag, became: "answer" }] })
      },
    ],
  }))

  // 1. Read folder + file, capped at 20,000 chars, note stays open with missed=0 during read, then answered.
  const seenLen = () => seen.length
  const note1 = god.wish(p, { text: "What did quest 1 build and what does the audit skill say?" })
  await c.waitUntil("note 1 answered after read", () => c.store.get("message", note1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(seenLen() === 2 && seen[1]!.thread === seen[0]!.thread, `Expected 2 turns in same thread, saw ${seenLen()}`)
  need(seen[1]!.message.includes("Exported invoices to CSV with tax_amount.") && seen[1]!.message.includes("Check pagination and rate limits."), `Read contents missing:\n${seen[1]!.message}`)
  const contentsPart = seen[1]!.message.split("Folder contents:\n")[1]?.split("\nOpen notes")[0] ?? ""
  need(contentsPart.length <= prompts.READ_LIMIT + 10, `Folder read exceeded 20,000 chars: ${contentsPart.length}`)
  need((c.store.get("message", note1.id)?.missed ?? 0) === 0, "Note must not count as missed during a read turn.")

  // 2. Routine-origin note CAN read.
  const note2 = god.wish(p, { text: "Run audit check", habit: "hab-audit" })
  await c.waitUntil("routine note answered after read", () => c.store.get("message", note2.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(seenLen() === 4 && seen[3]!.message.includes("Check pagination and rate limits."), "Routine-origin note must be allowed to read.")

  // 3. Four consecutive reads -> 2 granted, 3rd told reads are used up in same thread, 4th emits plain line + miss (missed=1) and next turn resends full prompt!
  const note3 = god.wish(p, { text: "Keep reading forever" })
  await c.waitUntil("note 3 missed after reads used up and then answered", () => c.store.get("message", note3.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(seenLen() === 9, `Expected 9 total turns, saw ${seenLen()}`)
  need(seen[6]!.message.includes("This is your last read for these notes"), "2nd read follow-up must warn it is the last read.")
  need(seen[7]!.message.includes("No more folder reads are left for these notes") && seen[7]!.thread === seen[6]!.thread,
    `3rd read must tell God in same thread that reads are used up:\n${seen[7]!.message}`)
  need(c.store.all("message").some(m => m.project === p.id && m.id.startsWith(`read-failed-${note3.id}-`) && m.text.includes("Could not read from the folder")),
    "4th read after reads used up must post one plain Could not read line in chat.")
  need((c.store.get("message", note3.id)?.missed ?? 0) === 1, `Expected missed=1 after 4th read request, got ${c.store.get("message", note3.id)?.missed}`)
  need(seen[8]!.message.startsWith(prompts.GOD), "Turn after a miss must resend the full prompt again.")
})
