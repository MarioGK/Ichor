import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { god, homeMod, makeBareRepo, scenario, setHomeUrl } from "../trial-kit.ts"

await scenario("multi-step turn: empty reply after refused save", async c => {
  const skill = "skills/release/SKILL.md"
  const rule = "Tag releases as rel-YYYY.MM.DD."
  setHomeUrl(makeBareRepo({
    "god/INSTRUCTIONS.md": "Be visual.\n",
    [skill]: `---\nname: release\ndescription: How we release.\n---\n${rule}\n`,
  }))
  await homeMod.refresh()
  const owner = c.store.save("user", { id: "owner-empty-save", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })

  for (const { kind, read, twice, recover } of [
    { kind: "quest", read: false, twice: false, recover: true },
    { kind: "answer", read: false, twice: false, recover: false },
    { kind: "answer", read: true, twice: true, recover: true },
    { kind: "quest", read: true, twice: true, recover: false },
  ]) {
    const label = `Refused-${kind}-${recover ? "recover" : "exhaust"}`
    const p = c.project({ name: label, push: "alone" })
    const project = () => c.store.get("project", p.id)!
    const step = () => god.godStep(project())
    const chat = () => c.store.all("message").filter(m => m.project === p.id && m.from === "god")
    const quest = kind === "quest"
    const paths = twice ? ["docs/x.md", "docs/y.md"] : ["docs/x.md"]
    const prompts: string[] = []
    const answer = "Release tags use rel-YYYY.MM.DD."
    const held = "Use date tags. I saved the rule."
    const attempts = recover ? 2 : 3
    const beforeAnswer = Number(read) + paths.length
    c.agent(byRole({
      god: t => {
        const index = prompts.length
        prompts.push(t.message)
        const tag = prompts[0]!.match(/\[([0-9a-f]{6})\]/i)?.[1]
        need(tag, `${label}: missing note tag`)
        // Repeat the quest even on empty replies and on the final retry.
        const actions = {
          notes: [{ id: tag, became: kind }],
          quests: quest ? [{ title: "Add healthz", goal: "Expose /healthz.", notes: [tag] }] : [],
        }
        if (read && index === 0) return json({ ...actions, reply: "Checking the skill.", read: [skill] })
        const file = paths[index - Number(read)]
        if (file) return json({ ...actions, reply: held, save: [{ file, text: rule, why: "Keep tag rule" }] })
        return json({ ...actions, reply: recover && index === beforeAnswer + 1 ? answer : "" })
      },
    }))

    try {
      const note = god.wish(p, { text: `${quest ? "Add healthz. " : ""}Save the release rule. What tag should I use?`, by: owner.id })
      const current = () => c.store.get("message", note.id)!
      await step()
      if (read) {
        await step()
        need(prompts[1]?.includes(rule), `${label}: missing skill contents in ${prompts[1]}`)
      }
      for (const path of paths) {
        await step()
        need(prompts.at(-1)?.includes(path), `${label}: missing refusal for ${path}`)
      }
      if (twice) need(prompts.at(-1)?.includes("No more folder saves are allowed"), `${label}: expected answer-only`)
      const started = project().turns?.owner?.started
      for (let attempt = 1; attempt <= attempts; attempt++) {
        await step()
        if (attempt === attempts) break
        const turn = project().turns?.owner
        need(turn && turn.started === started && turn.notes.includes(note.id) && turn.missed === attempt
          && turn.follow?.kind === (twice ? "answer-only" : "save-refused") && !turn.pending
          && turn.refused.length === paths.length && turn.saveRetries === 1 && turn.reads === Number(read),
          `${label}: lost turn after empty try ${attempt}: ${JSON.stringify(turn)}`)
        const m = current()
        need(quest
          ? m.note === "done" && m.became?.kind === "quest" && turn.done.quests?.length === 1
          : m.note === "open" && m.missed === attempt && m.state !== "failed",
          `${label}: wrong intermediate note ${JSON.stringify(m)}`)
        need(!chat().some(m => /^(reply|save-refused|save-bad|missed|unanswered)-/.test(m.id)),
          `${label}: published before retry: ${JSON.stringify(chat())}`)
        await step()
        const retry = prompts.at(-1)!
        need(paths.every(path => retry.includes(path)) && (!quest || retry.includes("Add healthz")),
          `${label}: missing refusal or completed quest in retry: ${retry}`)
      }

      const end = project()
      need(prompts.length === beforeAnswer + attempts && !end.reading?.length && !end.turns,
        `${label}: expected clean finish, got ${prompts.length} calls and ${JSON.stringify(end.turns)}`)
      const m = current()
      const quests = c.store.all("quest").filter(q => q.project === p.id)
      need(quests.length === Number(quest) && (!quest || m.became?.quest === quests[0]!.id),
        `${label}: wrong quests ${JSON.stringify(quests.map(q => q.title))}`)
      need(quest || recover
        ? m.note === "done" && m.became?.kind === kind
        : m.note === "open" && m.state === "failed" && m.missed === 3,
        `${label}: wrong final note ${JSON.stringify(m)}`)
      const messages = chat()
      const detail = `${label}: ${JSON.stringify(messages.map(m => m.text))}`
      need(!messages.some(m => m.text.includes(held) || m.text.includes("Checking the skill.") || m.saved?.length), detail)
      for (const path of paths) need(messages.filter(m => m.text.startsWith(`Not saved (${path}):`)).length === 1, detail)
      const replies = messages.filter(m => m.id.startsWith(`reply-${note.id}-`))
      need(recover ? replies.length === 1 && replies[0]!.text === answer : !replies.length, detail)
      const failures = messages.filter(m => /^(missed|unanswered)-/.test(m.id))
      need(failures.length === Number(!recover), detail)
      if (!recover) {
        const failure = failures[0]!
        need(quest ? failure.id.startsWith(`unanswered-${note.id}-`) : failure.id === `missed-${note.id}`, detail)
        need(failure.text.includes("I did not reply after the save was refused"), detail)
      }
    } finally {
      c.store.save("project", { ...project(), archived: Date.now(), reading: undefined, turns: undefined })
    }
  }
})
