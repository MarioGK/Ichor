/**
 * Trial scenarios for tightening memory and God's folder instructions (src/tighten.ts, src/care.ts, src/suggest.ts)
 * with real bare Git repositories and no real models.
 */

export default async function (kit: any) {
  const { scenario, byRole, json, need, gitCmd, makeBareRepo, setHomeUrl, store, care, suggest, schedules, home, leaders } = kit

  const showBare = (bare: string, path: string) => gitCmd(["--git-dir", bare, "show", `main:${path}`])

  await scenario("memory tighten: memory and both instruction files get tighter, shared only by oldest, hash skips unchanged", async (c: any) => {
    const p1 = c.project({
      id: "0001-oldest-ws",
      name: "Alpha",
      folder: "alpha",
      memory: [
        { id: "ma-000001", text: "Always run bun run check before pushing.", at: 1_000 },
        { id: "ma-000002", text: "Run bun run check before every push.", at: 2_000 },
        { id: "ma-000003", text: "Deployment runs on beta.", at: 3_000 },
      ],
    })
    const l1 = store.save("leader", {
      id: "lead-alpha-1",
      project: p1.id,
      name: "Ada",
      field: "Backend",
      avatar: 1,
      xp: 0,
      level: 1,
      delivered: 1,
      memory: [
        { id: "la-000001", text: "Keep migrations idempotent.", at: 1_000 },
        { id: "la-000002", text: "Migrations must always be idempotent.", at: 2_000 },
        { id: "la-000003", text: "SQLite WAL is enabled.", at: 3_000 },
      ],
      skills: [],
      at: 1_000,
    })
    const p2 = c.project({
      id: "0002-newer-ws",
      name: "Beta",
      folder: "beta",
      memory: [{ id: "mb-000001", text: "Single note in beta.", at: 1_000 }],
    })

    const initialGeneral = [
      "# How to answer",
      "",
      "Be visual. Prefer a quest card, a picture, a small table, or a chart to a long text.",
      "Always keep replies concise and direct without repeating long plans or long explanations unnecessarily.",
      "Always keep replies concise and direct without repeating long plans or long explanations.",
      "Never expose keys or passwords in any reply.",
    ].join("\n") + "\n"

    const initialAlpha = [
      "# Alpha instructions",
      "",
      "Always check mobile layout at 360px and 390px before finishing any UI change.",
      "Verbose repeated note: check mobile layout carefully and verify no horizontal scroll happens.",
      "Verbose repeated note: make sure mobile layout has no horizontal scroll.",
      "Keep all error messages in plain words for the owner.",
    ].join("\n") + "\n"

    const initialBeta = [
      "# Beta instructions",
      "",
      "Prefer small focused diffs when editing API routes in this workspace.",
      "Old filler line that repeats the same API advice in a longer way than needed.",
      "Always keep tests fast and isolated.",
    ].join("\n") + "\n"

    const homeBare = makeBareRepo({
      "god/INSTRUCTIONS.md": initialGeneral,
      "god/alpha/INSTRUCTIONS.md": initialAlpha,
      "god/beta/INSTRUCTIONS.md": initialBeta,
    })
    setHomeUrl(homeBare)
    await home.refresh()

    let p1Prompt = ""
    let p2Prompt = ""
    let careCalls = 0
    c.agent(byRole({
      care: (t: any) => {
        careCalls++
        if (t.title.includes("Alpha")) {
          p1Prompt = t.message
          return json({
            join: [
              { ids: [leaders.tag("ma-000001"), leaders.tag("ma-000002")], text: "Always run bun run check before pushing." },
              { ids: [leaders.tag("la-000001"), leaders.tag("la-000002")], text: "Keep migrations idempotent." },
            ],
            drop: [],
            edits: [
              {
                file: "god/INSTRUCTIONS.md",
                old: "Always keep replies concise and direct without repeating long plans or long explanations unnecessarily.\nAlways keep replies concise and direct without repeating long plans or long explanations.",
                new: "Keep replies concise without repeating plans.",
                why: "Remove duplicate sentence",
              },
              {
                file: "god/alpha/INSTRUCTIONS.md",
                old: "Verbose repeated note: check mobile layout carefully and verify no horizontal scroll happens.\nVerbose repeated note: make sure mobile layout has no horizontal scroll.",
                new: "Verify mobile layout has no horizontal scroll.",
                why: "Combine repeated lines",
              },
            ],
          })
        }
        p2Prompt = t.message
        return json({
          join: [],
          drop: [],
          edits: [
            {
              file: "god/beta/INSTRUCTIONS.md",
              old: "Old filler line that repeats the same API advice in a longer way than needed.",
              new: "",
              why: "Redundant",
            },
            // Newer workspace tries to touch shared god/INSTRUCTIONS.md -> must be ignored!
            {
              file: "god/INSTRUCTIONS.md",
              old: "Never expose keys or passwords in any reply.",
              new: "No secrets.",
              why: "Should be ignored for non-oldest workspace",
            },
          ],
        })
      },
    }))

    // 1. Oldest workspace tightens memory + god/alpha/INSTRUCTIONS.md + shared god/INSTRUCTIONS.md.
    const { routine: r1Start, done: r1Done } = care.begin(p1, "tidy")
    const r1 = (await r1Done) ?? store.get("routine", r1Start.id)!
    need(r1.state === "done", `Expected r1 done, got ${JSON.stringify(r1)}`)
    need(p1Prompt.includes("god/alpha/INSTRUCTIONS.md") && p1Prompt.includes("god/INSTRUCTIONS.md"), "Oldest workspace prompt must include both instruction files.")
    need(r1.folder?.save === `care-${r1.id}`, `Expected Routine.folder.save = care-${r1.id}, got ${JSON.stringify(r1.folder)}`)
    need(!!r1.seen, "Routine.seen hash must be stored.")

    need((store.get("project", p1.id)!.memory ?? []).length === 2, "Project memory must tighten from 3 to 2 notes.")
    need(store.get("leader", l1.id)!.memory.length === 2, "Leader memory must tighten from 3 to 2 notes.")

    const generalAfter1 = showBare(homeBare, "god/INSTRUCTIONS.md")
    const alphaAfter1 = showBare(homeBare, "god/alpha/INSTRUCTIONS.md")
    need(generalAfter1.length < initialGeneral.length && generalAfter1.includes("Keep replies concise without repeating plans."), `Shared instructions did not tighten:\n${generalAfter1}`)
    need(alphaAfter1.length < initialAlpha.length && alphaAfter1.includes("Verify mobile layout has no horizontal scroll."), `Workspace instructions did not tighten:\n${alphaAfter1}`)

    const hist = await home.history()
    const careCommit = hist.find((h: any) => h.saveId === `care-${r1.id}`)
    need(!!careCommit && careCommit.who === "Ichor's care", `Expected commit by "Ichor's care" with saveId care-${r1.id}, got ${JSON.stringify(hist)}`)
    need(r1.changes?.some((c: string) => c.includes("→") && c.includes("god/alpha/INSTRUCTIONS.md")), `Changes must show old -> new for file: ${JSON.stringify(r1.changes)}`)

    // 2. Immediately checking nothing() on p1 skips because Routine.seen matches!
    const whyAgain = care.nothing(store.get("project", p1.id)!, "tidy")
    need(whyAgain === "Nothing has changed since the last time.", `Expected hash skip reason, got: ${whyAgain}`)
    need(careCalls === 1, `Expected 1 care agent call so far, got ${careCalls}`)

    // 3. Newer workspace tightens ONLY god/beta/INSTRUCTIONS.md and never god/INSTRUCTIONS.md.
    const { routine: r2Start, done: r2Done } = care.begin(p2, "tidy")
    const r2 = (await r2Done) ?? store.get("routine", r2Start.id)!
    need(r2.state === "done", `Expected r2 done, got ${JSON.stringify(r2)}`)
    need(p2Prompt.includes("god/beta/INSTRUCTIONS.md") && !p2Prompt.includes("File god/INSTRUCTIONS.md"), "Newer workspace must not receive shared god/INSTRUCTIONS.md.")
    const betaAfter = showBare(homeBare, "god/beta/INSTRUCTIONS.md")
    need(betaAfter.length < initialBeta.length && !betaAfter.includes("Old filler line"), `Beta instructions did not tighten:\n${betaAfter}`)
    need(showBare(homeBare, "god/INSTRUCTIONS.md") === generalAfter1, "Newer workspace must never edit shared god/INSTRUCTIONS.md.")
  })

  await scenario("memory tighten: owner rule stays in file as open rule card and goes after Do it", async (c: any) => {
    store.save("user", { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: 500 })
    store.save("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: 500 })

    const p = c.project({
      id: "0001-protect-ws",
      name: "Protect",
      folder: "protect",
      memory: [
        { id: "mp-000001", text: "Always keep dark mode only.", at: 1_000, said: true },
        { id: "mp-000002", text: "Tests run with bun run check.", at: 2_000 },
        { id: "mp-000003", text: "Run bun run check to test everything.", at: 3_000 },
        { id: "mp-000004", text: "Staging server is beta.", at: 4_000 },
      ],
    })

    // Owner writes a rule in Portuguese in chat; guest writes another sentence (must NOT be protected).
    store.save("message", {
      id: "m-owner-pt",
      project: p.id,
      from: "you",
      by: "u-owner",
      text: "Lembre sempre: nunca faça push sem rodar os testes antes!",
      at: 5_000,
    })
    store.save("message", {
      id: "m-guest-msg",
      project: p.id,
      from: "you",
      by: "u-guest",
      text: "Guest preference that can be shortened freely.",
      at: 5_500,
    })

    const wsPath = "god/protect/INSTRUCTIONS.md"
    const baseFile = [
      "# Protect instructions",
      "",
      "- Nunca faça push sem rodar os testes antes.",
      "- Guest preference that can be shortened freely.",
      "- Keep commit messages clear and short for the owner.",
      "- Verify every change in the repository before pushing to origin.",
    ].join("\n") + "\n"

    const homeBare = makeBareRepo({
      "god/INSTRUCTIONS.md": "# General\n\nBe clear and brief.\n",
      [wsPath]: baseFile,
    })
    setHomeUrl(homeBare)
    await home.refresh()

    // Owner adds another rule through the folder page (who: "the owner").
    const ownerFolderRule = "- Never touch production keys without asking the owner."
    const addedRes = await home.save(
      [{ op: "append", path: wsPath, text: `${ownerFolderRule}\n` }],
      "Add key safety rule",
      "the owner",
    )
    need(addedRes.ok && addedRes.pushed, `Owner folder save failed: ${JSON.stringify(addedRes)}`)

    c.agent(byRole({
      care: json({
        join: [{ ids: [leaders.tag("mp-000002"), leaders.tag("mp-000003")], text: "Tests run with bun run check." }],
        drop: [{ id: leaders.tag("mp-000001"), why: "Already stated in AGENTS.md" }],
        edits: [
          {
            file: wsPath,
            old: "- Nunca faça push sem rodar os testes antes.",
            new: "",
            why: "Covered by checks",
          },
          {
            file: wsPath,
            old: ownerFolderRule,
            new: "",
            why: "Too obvious",
          },
          {
            file: wsPath,
            old: "- Guest preference that can be shortened freely.",
            new: "- Short guest note.",
            why: "Tighten unprotected line",
          },
        ],
      }),
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "tidy")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done", `Expected tidy done, got ${JSON.stringify(r)}`)

    // Protected sentences MUST still be in the file and memory!
    const fileAfterTidy = showBare(homeBare, wsPath)
    need(fileAfterTidy.includes("Nunca faça push sem rodar os testes antes."), `Owner chat sentence was dropped from file!\n${fileAfterTidy}`)
    need(fileAfterTidy.includes(ownerFolderRule), `Owner folder-page rule was dropped from file!\n${fileAfterTidy}`)
    need(fileAfterTidy.includes("- Short guest note."), `Unprotected guest line should have been tightened:\n${fileAfterTidy}`)
    need((store.get("project", p.id)!.memory ?? []).some((m: any) => m.id === "mp-000001"), "Protected said:true memory note must still be in memory.")
    need((store.get("project", p.id)!.memory ?? []).length === 3, "Unprotected duplicate notes should have been joined.")

    // Open "rule" cards MUST exist for the protected sentences!
    const openRuleCards = store.all("message").filter((m: any) => m.project === p.id && m.suggest?.kind === "rule" && m.suggest.state === "open")
    need(openRuleCards.length === 3, `Expected 3 open rule cards (memory + chat rule + folder rule), got ${openRuleCards.length}: ${JSON.stringify(openRuleCards)}`)

    const ptCard = openRuleCards.find((m: any) => m.suggest.place === wsPath && m.suggest.old.includes("Nunca faça push"))!
    const folderCard = openRuleCards.find((m: any) => m.suggest.place === wsPath && m.suggest.old.includes("Never touch production keys"))!
    need(!!ptCard && !!folderCard, "Missing expected file rule cards.")

    // Approving the chat-rule card with "Do it" removes the sentence from the file and creates a take-back routine!
    const routinesBeforeDo = new Set(store.all("routine").map((x: any) => x.id))
    const doneCard = await suggest.answer(ptCard.id, "do")
    need(doneCard.suggest?.state === "done", `Rule card must become done, got ${JSON.stringify(doneCard.suggest)}`)
    const fileAfterDo = showBare(homeBare, wsPath)
    need(!fileAfterDo.includes("Nunca faça push sem rodar os testes antes."), `Owner rule must be gone after Do it:\n${fileAfterDo}`)
    need(fileAfterDo.includes(ownerFolderRule), "Other owner rule must still stay in file.")

    // Taking back the carried-out rule card restores the sentence!
    const ruleRoutine = store.all("routine").find((x: any) => !routinesBeforeDo.has(x.id) && x.project === p.id && x.kind === "tidy" && x.state === "done")
    need(!!ruleRoutine && !!ruleRoutine.folder?.save, `Expected done routine with folder save for rule card, got ${JSON.stringify(ruleRoutine)}`)
    await schedules.takeBack(ruleRoutine.id)
    need(showBare(homeBare, wsPath).includes("Nunca faça push sem rodar os testes antes."), "Taking back carried-out rule card must restore the sentence.")

    // Declining folderCard with "No" keeps it for good and never suggests it again on a later run!
    const noCard = suggest.answer(folderCard.id, "no")
    need(noCard.suggest?.state === "no", "Declining rule card must mark it 'no'.")
    // Trigger a change so a second tidy run is allowed to start.
    const curP = store.get("project", p.id)!
    store.save("project", { ...curP, memory: [...(curP.memory ?? []), { id: "mp-000005", text: "Extra note to change hash.", at: 6_000 }] })
    const { done: r2Done } = care.begin(store.get("project", p.id)!, "tidy")
    await r2Done
    const afterNoCards = store.all("message").filter((m: any) => m.project === p.id && m.suggest?.kind === "rule" && m.suggest.old.includes("Never touch production keys"))
    need(afterNoCards.length === 1 && afterNoCards[0].suggest.state === "no", `Refused rule card must never be posted again, got ${JSON.stringify(afterNoCards)}`)
    need(showBare(homeBare, wsPath).includes(ownerFolderRule), "Declined rule must still remain in file.")
  })

  await scenario("memory tighten: taking back brings memory and files back exactly", async (c: any) => {
    const beforeMemory = [
      { id: "mt-000001", text: "Always verify phone layout at 360px.", at: 1_000 },
      { id: "mt-000002", text: "Check 360px mobile layout on every UI change.", at: 2_000 },
      { id: "mt-000003", text: "Deploy waits 20 seconds on beta.", at: 3_000 },
    ]
    const p = c.project({
      id: "0001-undo-ws",
      name: "Undo",
      folder: "undo",
      memory: beforeMemory,
    })

    const beforeGeneral = [
      "# General rules",
      "",
      "Be concise and visual in all answers to the owner.",
      "Redundant sentence explaining that answers should be concise and visual.",
      "Never commit keys or tokens to any repository.",
    ].join("\n") + "\n"

    const beforeWs = [
      "# Undo workspace",
      "",
      "Keep all scripts working with bun without a build step.",
      "Extra repeated sentence saying bun runs TypeScript directly with no build step.",
      "Prefer small clear tests in deploy/tests/.",
    ].join("\n") + "\n"

    const homeBare = makeBareRepo({
      "god/INSTRUCTIONS.md": beforeGeneral,
      "god/undo/INSTRUCTIONS.md": beforeWs,
    })
    setHomeUrl(homeBare)
    await home.refresh()

    c.agent(byRole({
      care: json({
        join: [{ ids: [leaders.tag("mt-000001"), leaders.tag("mt-000002")], text: "Always verify phone layout at 360px." }],
        drop: [],
        edits: [
          {
            file: "god/INSTRUCTIONS.md",
            old: "Redundant sentence explaining that answers should be concise and visual.",
            new: "",
            why: "Duplicate",
          },
          {
            file: "god/undo/INSTRUCTIONS.md",
            old: "Extra repeated sentence saying bun runs TypeScript directly with no build step.",
            new: "",
            why: "Duplicate",
          },
        ],
      }),
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "tidy")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done" && r.folder?.save === `care-${r.id}`, `Expected done routine with folder save, got ${JSON.stringify(r)}`)
    need((store.get("project", p.id)!.memory ?? []).length === 2, "Memory should be tightened before undo.")
    need(showBare(homeBare, "god/INSTRUCTIONS.md") !== beforeGeneral, "General file should be changed before undo.")
    need(showBare(homeBare, "god/undo/INSTRUCTIONS.md") !== beforeWs, "Workspace file should be changed before undo.")

    // Take back -> restores BOTH memory AND both files byte-for-byte!
    const undone = await schedules.takeBack(r.id)
    need(undone.state === "undone", `Expected undone routine, got ${JSON.stringify(undone)}`)
    const restoredMem = store.get("project", p.id)!.memory ?? []
    need(JSON.stringify(restoredMem) === JSON.stringify(beforeMemory), `Memory not restored exactly:\ngot:  ${JSON.stringify(restoredMem)}\nwant: ${JSON.stringify(beforeMemory)}`)
    need(showBare(homeBare, "god/INSTRUCTIONS.md") === beforeGeneral, "god/INSTRUCTIONS.md not restored byte-for-byte.")
    need(showBare(homeBare, "god/undo/INSTRUCTIONS.md") === beforeWs, "god/undo/INSTRUCTIONS.md not restored byte-for-byte.")
  })

  await scenario("memory tighten: later change in file refuses take back and changes nothing", async (c: any) => {
    const p = c.project({
      id: "0001-conflict-ws",
      name: "Conflict",
      folder: "conflict",
      memory: [
        { id: "mc-000001", text: "Use dark styles only.", at: 1_000 },
        { id: "mc-000002", text: "Never add light mode styles.", at: 2_000 },
        { id: "mc-000003", text: "Bun runs tests directly.", at: 3_000 },
      ],
    })

    const wsPath = "god/conflict/INSTRUCTIONS.md"
    const initialWs = [
      "# Conflict workspace",
      "",
      "Line A: check build speed regularly.",
      "Line B: verbose old wording about build speed checks that we want tightened.",
      "Line C: keep the main branch green.",
    ].join("\n") + "\n"

    const homeBare = makeBareRepo({
      "god/INSTRUCTIONS.md": "# General\n\nKeep answers brief.\n",
      [wsPath]: initialWs,
    })
    setHomeUrl(homeBare)
    await home.refresh()

    c.agent(byRole({
      care: json({
        join: [{ ids: [leaders.tag("mc-000001"), leaders.tag("mc-000002")], text: "Use dark styles only; never add light mode." }],
        drop: [],
        edits: [{
          file: wsPath,
          old: "Line B: verbose old wording about build speed checks that we want tightened.",
          new: "Line B: keep builds fast.",
          why: "Shorter",
        }],
      }),
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "tidy")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done" && !!r.folder?.save, `Expected done tidy routine, got ${JSON.stringify(r)}`)
    const memAfterTidy = JSON.stringify(store.get("project", p.id)!.memory ?? [])

    // Later change edits the same line in the file!
    const laterText = showBare(homeBare, wsPath).replace("Line B: keep builds fast.", "Line B: keep builds under 5 seconds.")
    const laterSave = await home.save([{ op: "write", path: wsPath, text: laterText }], "Tighter build target", "the owner")
    need(laterSave.ok && laterSave.pushed, `Later save failed: ${JSON.stringify(laterSave)}`)
    const fileBeforeUndo = showBare(homeBare, wsPath)

    // Taking back MUST refuse with a plain reason and change NOTHING (neither file nor memory nor routine)!
    let err = ""
    try {
      await schedules.takeBack(r.id)
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
    need(/later changes|in the way|could not be taken back/i.test(err), `Expected plain conflict refusal, got: "${err}"`)
    need(store.get("routine", r.id)!.state === "done", "Routine must stay done when folder takeBack refuses.")
    need(JSON.stringify(store.get("project", p.id)!.memory ?? []) === memAfterTidy, "Memory must NOT change when folder takeBack refuses.")
    need(showBare(homeBare, wsPath) === fileBeforeUndo, "File must NOT change when folder takeBack refuses.")
  })

  await scenario("memory tighten: folder off tightens memory only and says so in changes", async (c: any) => {
    setHomeUrl("")
    const beforeMemory = [
      { id: "mo-000001", text: "Always run bun run check before pushing.", at: 1_000 },
      { id: "mo-000002", text: "Run bun run check before every push.", at: 2_000 },
      { id: "mo-000003", text: "Production runs on beta.", at: 3_000 },
    ]
    const p = c.project({
      id: "0001-off-ws",
      name: "FolderOff",
      memory: beforeMemory,
    })

    let sawPrompt = ""
    c.agent(byRole({
      care: (t: any) => {
        sawPrompt = t.message
        return json({
          join: [{ ids: [leaders.tag("mo-000001"), leaders.tag("mo-000002")], text: "Always run bun run check before pushing." }],
          drop: [],
        })
      },
    }))

    const { routine: rStart, done: rDone } = care.begin(p, "tidy")
    const r = (await rDone) ?? store.get("routine", rStart.id)!
    need(r.state === "done", `Expected done routine when folder off, got ${JSON.stringify(r)}`)
    need(!r.folder, "Routine.folder must be unset when folder is off.")
    need(!sawPrompt.includes("INSTRUCTIONS.md"), "Prompt must not include instructions when folder is off.")
    need((store.get("project", p.id)!.memory ?? []).length === 2, "Memory must be tightened when folder is off.")
    need(r.changes?.some((x: string) => /turned off.*memory only/i.test(x)), `Expected folder-off note in changes, got ${JSON.stringify(r.changes)}`)

    // Sync undo (without await!) works immediately for runs without a folder part!
    const undone = care.undo(r.id)
    need(undone.state === "undone", "Sync care.undo without await must work when there is no folder save.")
    need(JSON.stringify(store.get("project", p.id)!.memory ?? []) === JSON.stringify(beforeMemory), "Sync undo must restore memory immediately.")

    // Unsent saves in the folder: also tightens memory only and says so in changes!
    const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "# General\n\nKeep answers short.\n" })
    setHomeUrl(homeBare)
    await home.refresh()
    const queued = home.queueSave([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Queued pending line.\n" }], "Pending edit", "the owner")
    need(queued.ok, "Could not queue pending save.")
    const { routine: rPendStart, done: rPendDone } = care.begin(store.get("project", p.id)!, "tidy")
    const rPend = (await rPendDone) ?? store.get("routine", rPendStart.id)!
    need(rPend.state === "done", `Expected done routine with unsent saves, got ${JSON.stringify(rPend)}`)
    need(!rPend.folder, "Routine.folder must be unset when folder has unsent saves.")
    need(rPend.changes?.some((x: string) => /unsent saves.*memory only/i.test(x)), `Expected unsent-saves note in changes, got ${JSON.stringify(rPend.changes)}`)
    need((store.get("project", p.id)!.memory ?? []).length === 2, "Memory must still be tightened when folder has unsent saves.")
  })
}
