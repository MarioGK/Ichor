/**
 * Trial scenarios for Learn with a named source (src/lessons.ts, src/care.ts, src/suggest.ts)
 * with real bare Git repositories and no real models.
 */

export default async function (kit: any) {
  const { scenario, byRole, json, need, gitCmd, makeBareRepo, setHomeUrl, store, care, suggest, schedules, home, leaders } = kit

  const bareHead = (bare: string) => gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  const bareCountBetween = (bare: string, from: string, to: string) =>
    Number(gitCmd(["--git-dir", bare, "rev-list", "--count", `${from}..${to}`]).trim())
  const showBare = (bare: string, path: string) => gitCmd(["--git-dir", bare, "show", `main:${path}`])

  await scenario("learn: Angel finding gives a lesson with plain source and drops unsourced or invented changes", async (c: any) => {
    const p = c.project({ push: "alone" })
    let judgeRound = 0
    let carePrompt = ""
    let leaderId = ""

    c.agent(byRole({
      leader: json({
        summary: "Write layout.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write layout", brief: "Create layout.txt", role: "builder", done_means: "layout.txt says 360px ok", files: ["layout.txt"], after: [] }],
        tests: ["layout.txt says 360px ok"],
        ask: false,
      }),
      builder: (t: any) => {
        t.write("layout.txt", "overflow\n")
        t.ship("Write layout.txt")
        return json({ done: true, summary: "Wrote layout.txt.", checks: [{ what: "cat layout.txt", passed: true, saw: "overflow" }] })
      },
      repair: (t: any) => {
        t.write("layout.txt", "360px ok\n")
        t.ship("Fix 360px overflow in layout.txt")
        return json({ done: true, summary: "Fixed 360px overflow.", checks: [{ what: "cat layout.txt", passed: true, saw: "360px ok" }] })
      },
      check: json({ passed: true, checks: [], problems: [] }),
      judge: () => {
        judgeRound++
        if (judgeRound === 1) {
          return json({
            passed: false,
            evidence: [],
            findings: [{ text: "Horizontal scroll at 360px width in layout.txt", plain: "Page scrolls sideways at 360px.", stops: "must", was: 0 }],
            problems: ["Horizontal scroll at 360px width in layout.txt"],
          })
        }
        return json({ passed: true, evidence: ["layout.txt says 360px ok"], findings: [], problems: [] })
      },
      care: (t: any) => {
        carePrompt = t.message
        return json({
          changes: [
            // Missing source -> must be dropped!
            { kind: "memory", leader: leaders.tag(leaderId), text: "Dropped because no source", why: "No source" },
            // Invented source -> must be dropped!
            { kind: "memory", leader: leaders.tag(leaderId), text: "Dropped because invented source", why: "Invented", source: ["Q999-F9"] },
            // Valid source from Angel finding -> must be applied with plain-words Memory.from!
            { kind: "memory", leader: leaders.tag(leaderId), text: "Always test 360px width so nothing scrolls sideways.", why: "Caught by Angel", source: ["Q1-F1"] },
          ],
        })
      },
    }))

    const q = c.post(p, { title: "Mobile layout", goal: "layout.txt says 360px ok" })
    const doneQ = await c.waitFor(q.id, (x: any) => x.state === "delivered" && !!x.cleaned)
    leaderId = doneQ.hero!
    need(!!leaderId && (doneQ.findings?.length ?? 0) === 1, `Expected 1 Angel finding on Q1, got: ${JSON.stringify(doneQ.findings)}`)

    const { routine: rStart, done: rDone } = care.begin(store.get("project", p.id)!, "improve")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done", `Expected learn run done, got: ${JSON.stringify(r)}`)
    need(carePrompt.includes("[Q1-F1]") && carePrompt.includes("must"), `Prompt must include [Q1-F1] with weight:\n${carePrompt}`)

    const hero = store.get("leader", leaderId)!
    const lesson = hero.memory.find((m: any) => m.text.includes("360px width"))
    need(!!lesson, `Expected Leader memory lesson to be stored, got: ${JSON.stringify(hero.memory)}`)
    need(lesson.from === "Quest 1, found by the Angel", `Expected plain Angel source in Memory.from, got: ${lesson.from}`)
    need(!hero.memory.some((m: any) => m.text.includes("Dropped")), "Unsourced and invented-source changes must be dropped.")
    need(r.changes?.length === 1 && r.changes[0]!.includes("Quest 1, found by the Angel"), `Expected source shown in changes: ${JSON.stringify(r.changes)}`)

    // Nothing new since last run -> nothing() says "Nothing new to learn."
    need(care.nothing(store.get("project", p.id)!, "improve") === "Nothing new to learn.", "Expected Nothing new to learn. after learn run.")
  })

  await scenario("learn: owner chat correction gives a God memory note and taking back removes it", async (c: any) => {
    const t0 = Date.parse("2026-06-12T12:00:00Z")
    store.save("user", { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: t0 - 10_000 })
    store.save("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: t0 - 10_000 })
    const p = c.project({ name: "ChatLearn" })
    const room = store.save("room", { id: "room-chat-g", name: "Guests", owner: "u-owner", members: ["u-owner", "u-guest"], gods: [p.id], at: t0 - 10_000 })

    // No ended quests at all — ONLY an owner correction in workspace chat (plus a guest room message that must stay out).
    store.save("message", { id: "m-prev-000001", project: p.id, from: "god", text: "I wrote a long summary paragraph.", at: t0 - 60_000 })
    const corrMsg = store.save("message", { id: "m-corr-abcdef", project: p.id, from: "you", by: "u-owner", text: "No, I meant show proof first and keep it to two sentences.", at: t0 })
    store.save("message", { id: "m-room-999999", project: p.id, room: room.id, from: "you", by: "u-owner", text: "No, I meant guest room secret text.", at: t0 + 1_000 })

    // Even with zero ended quests, the owner correction wakes up Learn!
    need(care.nothing(p, "improve") === undefined, "Chat correction must make care.nothing(p, 'improve') return undefined.")

    let carePrompt = ""
    const corrId = `M-${leaders.tag(corrMsg.id)}`
    c.agent(byRole({
      care: (t: any) => {
        carePrompt = t.message
        return json({
          changes: [
            { kind: "god", text: "Lead with proof and keep explanations to at most two sentences.", why: "Owner corrected reply style", source: [corrId] },
          ],
        })
      },
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "improve")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done", `Expected learn run done, got: ${JSON.stringify(r)}`)
    need(carePrompt.includes(`[${corrId}]`) && carePrompt.includes("long summary paragraph"), `Prompt must include correction with prior message:\n${carePrompt}`)
    need(!carePrompt.includes("guest room secret text"), "Guest room message must never enter Learn prompt.")

    const memAfter = store.get("project", p.id)!.memory ?? []
    const note = memAfter.find((m: any) => m.text.includes("Lead with proof"))
    need(!!note && note.from === "your message of 12 June", `Expected God memory note with plain date source, got: ${JSON.stringify(memAfter)}`)
    need(r.changes?.length === 1 && r.changes[0]!.includes("your message of 12 June"), `Expected source shown in changes: ${JSON.stringify(r.changes)}`)

    // Taking back removes the note from God's memory!
    const undone = await schedules.takeBack(r.id)
    need(undone.state === "undone", `Expected undone routine, got: ${JSON.stringify(undone)}`)
    const memUndone = store.get("project", p.id)!.memory ?? []
    need(!memUndone.some((m: any) => m.text.includes("Lead with proof")), `Take back must remove the God memory note, got: ${JSON.stringify(memUndone)}`)
  })

  await scenario("learn: skill card writes nothing to bare repo before Do it and one commit after Do it", async (c: any) => {
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "# General\n\nBe brief.\n" })
    setHomeUrl(homeBare)
    await home.refresh()

    const now = Date.now()
    const p = c.project({ name: "SkillLearn" })
    const ada = store.save("leader", {
      id: "lead-sk-112233",
      project: p.id,
      name: "Ada",
      field: "Checks",
      avatar: 1,
      xp: 100,
      level: 2,
      delivered: 2,
      memory: [],
      skills: [
        { id: "sk-prov-aabbcc", name: "Phone check", text: "Run bun run phone and inspect phone-sheet.png before pushing.", tried: 2, at: now - 10_000 },
      ],
      at: now - 20_000,
    })

    // Two delivered quests so both Leader skill (tried >= 2) and two delivered quests can prove folder-skills.
    store.save("quest", { id: "q-sk-1", n: 1, project: p.id, title: "Phone header", goal: "Fix header on 360px", state: "delivered", round: 1, at: now - 8_000, ended: now - 7_000, hero: ada.id })
    store.save("quest", { id: "q-sk-2", n: 2, project: p.id, title: "Phone footer", goal: "Fix footer on 390px", state: "delivered", round: 1, at: now - 5_000, ended: now - 4_000, hero: ada.id })

    const skillSourceId = `S-${leaders.tag("sk-prov-aabbcc")}`
    const commitBefore = bareHead(homeBare)

    c.agent(byRole({
      care: json({
        changes: [
          // Unproved (only 1 delivered quest) -> must be dropped!
          { kind: "folder-skill", name: "unproved-only-one", description: "Only one quest", text: "Should be dropped.", why: "Q1", source: ["Q1"] },
          // Proved by Leader skill with tried >= 2 -> Card 1!
          {
            kind: "folder-skill",
            name: "phone-check",
            description: "Check mobile screens at 360px and 390px before pushing UI changes",
            text: "## Steps\n\n1. Run `bun run phone`.\n2. Inspect `$HOME/ichor/shots/phone-sheet.png`.",
            why: "Proved twice by Ada",
            source: [skillSourceId],
          },
          // Proved by two delivered quests (Q1 and Q2) -> Card 2 (we will decline with No)!
          {
            kind: "folder-skill",
            name: "sticky-footer-audit",
            description: "Audit sticky footer clearance over inputs on narrow viewports",
            text: "Check that sticky bottom bars never cover focused inputs on narrow screens.",
            why: "Proved on Q1 and Q2",
            source: ["Q1", "Q2"],
          },
        ],
      }),
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "improve")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done", `Expected learn run done, got: ${JSON.stringify(r)}`)

    const card1 = store.get("message", `suggest-${r.id}-1`)!
    const card2 = store.get("message", `suggest-${r.id}-2`)!
    need(card1?.suggest?.kind === "skill" && card1.suggest.name === "phone-check" && card1.suggest.state === "open", `Missing open skill card 1: ${JSON.stringify(card1)}`)
    need(card2?.suggest?.kind === "skill" && card2.suggest.name === "sticky-footer-audit" && card2.suggest.state === "open", `Missing open skill card 2: ${JSON.stringify(card2)}`)
    need(store.get("message", `suggest-${r.id}-3`) === undefined, "Unproved folder-skill must not create a 3rd card.")

    // BEFORE No or Do it: bare repository MUST still be at exact commitBefore!
    need(bareHead(homeBare) === commitBefore, `Bare repo changed before approval! before=${commitBefore} now=${bareHead(homeBare)}`)

    // Press "No" on card 2 -> bare repository STILL unchanged!
    const declined = suggest.answer(card2.id, "no")
    need(declined.suggest?.state === "no", "Card 2 must be declined.")
    await home.refresh()
    need(bareHead(homeBare) === commitBefore, `Bare repo changed after No! before=${commitBefore} now=${bareHead(homeBare)}`)

    // Press "Do it" TWICE concurrently on card 1 -> writes ONCE (exactly 1 new commit in bare repo)!
    const [a1, a2] = await Promise.all([
      suggest.answer(card1.id, "do"),
      suggest.answer(card1.id, "do"),
    ])
    need(a1.suggest?.state === "done" && a2.suggest?.state === "done", "Card 1 must be done after Do it.")
    await home.refresh()

    const commitAfter = bareHead(homeBare)
    need(commitAfter !== commitBefore, "Bare repo must have a new commit after Do it.")
    need(bareCountBetween(homeBare, commitBefore, commitAfter) === 1, `Expected exactly 1 new commit in bare repo, got ${bareCountBetween(homeBare, commitBefore, commitAfter)}.`)

    const skillText = showBare(homeBare, "skills/phone-check/SKILL.md")
    const parsed = home.parseSkill("skills/phone-check/SKILL.md", skillText)
    need(parsed.ok && parsed.name === "phone-check", `Saved SKILL.md must pass parseSkill: ${!parsed.ok ? parsed.error : ""}`)
    need(skillText.trimEnd().endsWith(`Source: ${card1.suggest.from.join("; ")}`), `Source must stand at the end of SKILL.md:\n${skillText}`)

    // Refuses with a plain reason when the skill name is already taken by different text (no extra commit!).
    const conflictCard = store.save("message", {
      id: "suggest-conflict-1",
      project: p.id,
      from: "god",
      text: "Suggestion: add skill phone-check",
      asks: false,
      at: Date.now(),
      suggest: {
        key: "skill:phone-check-conflict",
        kind: "skill",
        name: "phone-check",
        description: "Completely different skill under same name",
        text: "Different instructions that must not overwrite phone-check.",
        from: ["Quest 1", "Quest 2"],
        why: "Conflict test",
        state: "open",
      },
    })
    let conflictErr = ""
    try { await suggest.answer(conflictCard.id, "do") } catch (e) { conflictErr = e instanceof Error ? e.message : String(e) }
    need(/already exists|different text/i.test(conflictErr), `Expected name-taken refusal, got: "${conflictErr}"`)
    need(store.get("message", conflictCard.id)!.suggest?.state === "open", "Conflicting skill card must stay open.")
    await home.refresh()
    need(bareHead(homeBare) === commitAfter, "Conflicting skill card must not write to bare repo.")

    // Saved skill can be taken back in the folder page as any save!
    const tb = await home.takeBack(commitAfter, "the owner")
    need(tb.ok, `Folder takeBack of saved skill failed: ${JSON.stringify(tb)}`)
    const afterTb = await home.read("skills/phone-check/SKILL.md")
    need(afterTb === undefined, `Taken-back skill file should be removed, still found: ${JSON.stringify(afterTb)}`)
  })
}
