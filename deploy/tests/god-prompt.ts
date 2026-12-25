/**
 * Checks for the really small God prompt, single-ability lines, 1,500-char folder budget,
 * delta later turns, full resend after a miss/unreadable answer, rooms isolation,
 * FIRST_INSTRUCTIONS vs src/blocks.ts, and the Saved-in chat line.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FORMS, isDrawingBlock, parseBlocks } from "../../src/blocks.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-god-prompt-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const god = await import("../../src/god.ts")
  const home = await import("../../src/home.ts")
  const store = await import("../../src/store.ts")
  const rooms = await import("../../src/rooms.ts")
  const { setHabit, removeHabit } = await import("../../src/habits.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Leader = import("../../src/types.ts").Leader
  type RunTold = import("../../src/types.ts").RunTold

  // 1. Fixed text limit (<= 400) and ability lines total limit (<= 700).
  need(prompts.GOD.length <= prompts.GOD_LIMIT && prompts.GOD_LIMIT === 400,
    `GOD fixed prompt exceeds 400 chars: ${prompts.GOD.length} > ${prompts.GOD_LIMIT}`)
  const allAbilities = prompts.abilitiesText(prompts.ABILITIES_ORDER)
  need(allAbilities.length <= prompts.ABILITIES_LIMIT && prompts.ABILITIES_LIMIT === 700,
    `Ability lines exceed 700 chars: ${allAbilities.length} > ${prompts.ABILITIES_LIMIT}`)
  need(prompts.GOD.includes('"asks":false'), "GOD fixed prompt must include asks field.")
  need(/repeat plans/i.test(prompts.GOD), "GOD fixed prompt must include repeat plans rule.")
  need(prompts.ABILITIES.folder.includes("skills/<k>/SKILL.md") && !prompts.ABILITIES.folder.includes("god/[<ws>/]INSTRUCTIONS.md|skills"),
    `ABILITIES.folder must keep skills/<k>/SKILL.md unmistakable: ${prompts.ABILITIES.folder}`)
  need(prompts.ABILITIES.leader.includes('"leader":"Name"'), `ABILITIES.leader must describe leader field: ${prompts.ABILITIES.leader}`)

  // 2. FIRST_INSTRUCTIONS vs src/blocks.ts: every form named is one the chat draws, and all FORMS are covered.
  {
    const seenKinds = new Set<string>()
    // Check every bracketed form inside backticks (e.g. `[quest 12]`, `[pictures 12]`, `[logo]`).
    for (const m of home.FIRST_INSTRUCTIONS.matchAll(/`(\[[^`\n]+\])`/g)) {
      const sample = m[1]!
      const bs = parseBlocks(sample, { brackets: true })
      need(bs.length === 1 && isDrawingBlock(bs[0]!), `FIRST_INSTRUCTIONS promises bracket form not drawn by src/blocks.ts: ${sample}`)
      need((FORMS as readonly string[]).includes(bs[0]!.kind), `Bracket form kind not in FORMS: ${bs[0]!.kind}`)
      seenKinds.add(bs[0]!.kind)
    }
    // Check every fenced block example in FIRST_INSTRUCTIONS.
    for (const m of home.FIRST_INSTRUCTIONS.matchAll(/```(\w+)\n([\s\S]*?)```/g)) {
      const fenced = m[0]!
      const bs = parseBlocks(fenced, { brackets: true })
      need(bs.length === 1 && isDrawingBlock(bs[0]!), `FIRST_INSTRUCTIONS promises fenced block not drawn by src/blocks.ts:\n${fenced}`)
      need((FORMS as readonly string[]).includes(bs[0]!.kind), `Fenced form kind not in FORMS: ${bs[0]!.kind}`)
      seenKinds.add(bs[0]!.kind)
    }
    // Check Markdown table mention + verify parseBlocks draws a Markdown table.
    if (/table/i.test(home.FIRST_INSTRUCTIONS) && home.FIRST_INSTRUCTIONS.includes("|")) {
      const tb = parseBlocks("| A | B |\n| --- | --- |\n| 1 | 2 |", { brackets: true })
      need(tb.length === 1 && tb[0]!.kind === "table", "src/blocks.ts failed to parse Markdown table.")
      seenKinds.add("table")
    }
    // Every form in FORMS is present, and no unsupported visual form is promised.
    for (const f of FORMS) need(seenKinds.has(f), `FIRST_INSTRUCTIONS does not cover form "${f}" from src/blocks.ts.`)
    need(!/\b(mermaid|pie chart|scatter|iframe|<svg|<html)\b/i.test(home.FIRST_INSTRUCTIONS),
      "FIRST_INSTRUCTIONS promises an unsupported visual form.")
  }

  // 3. 1,500-char folder limit, also with very long files: cuts at line boundaries and names readable files.
  {
    const longGen = Array.from({ length: 120 }, (_, i) => `General rule line ${i + 1}: keep replies concise and visual.`).join("\n")
    const longWs = Array.from({ length: 120 }, (_, i) => `Workspace rule line ${i + 1}: check billing invariants carefully.`).join("\n")
    const manySkills = Array.from({ length: 50 }, (_, i) => ({
      name: `skill-${String(i + 1).padStart(2, "0")}`,
      path: `skills/skill-${String(i + 1).padStart(2, "0")}/SKILL.md`,
      description: `Detailed operational playbook number ${i + 1} for deployment and verification.`,
    }))

    const formatted = prompts.formatFolder({
      folder: "lantern",
      general: longGen,
      workspace: longWs,
      skills: manySkills,
    })
    const section = `\nInstructions from the folder:\n${formatted}\n`
    need(section.length <= prompts.FOLDER_LIMIT, `Folder section exceeded 1,500 chars: ${section.length}`)
    need(formatted.includes("…(cut; read god/INSTRUCTIONS.md)"), `General cut notice missing:\n${formatted}`)
    need(formatted.includes("…(cut; read god/lantern/INSTRUCTIONS.md)"), `Workspace cut notice missing:\n${formatted}`)
    need(formatted.includes("…(cut; read skills)"), `Skills cut notice missing:\n${formatted}`)
    // Verify clean line cuts (no half-written "General rule line" or "Workspace rule line").
    for (const line of formatted.split("\n")) {
      if (line.startsWith("General rule line ")) need(line.endsWith("visual."), `Mid-line cut in general: "${line}"`)
      if (line.startsWith("Workspace rule line ")) need(line.endsWith("carefully."), `Mid-line cut in workspace: "${line}"`)
    }

    // Even a single giant line with no newlines must stay <= 1,500 chars and still name the file.
    const singleLine = prompts.formatFolder({
      folder: "lantern",
      general: "x".repeat(5_000),
      skills: [],
    })
    need(`\nInstructions from the folder:\n${singleLine}\n`.length <= prompts.FOLDER_LIMIT, "Single huge line exceeded 1,500 chars.")
    need(singleLine.includes("read god/INSTRUCTIONS.md"), "Single huge line must still name readable file.")
  }

  // Set up store fixtures for state, abilities, delta turns, and rooms.
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const guest = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const p: Project = store.save("project", {
    id: "proj-main",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    folder: "lantern",
  })

  const note1 = god.wish(p, { text: "Add a pagination control to the audit log table.", by: owner.id })

  // 4. Ability selection strictly by state (never by word lists or guesses), and each ability sent at most once per thread.
  {
    // Minimal state: no quests, no Leaders, no other Gods, folder off -> only routines + remember.
    const t1 = god.buildTurn(p, undefined, [note1], "", { on: false, skills: [] }, undefined)
    need(t1.full === true, "First turn must be full.")
    need(t1.message.startsWith(prompts.GOD), "Full turn must start with GOD fixed text.")
    need(t1.told.abilities.join(",") === "routines,remember", `Expected only routines,remember in empty workspace; got ${t1.told.abilities.join(",")}`)
    for (const absent of ["steer", "leader", "tell", "folder", "room"]) {
      need(!t1.message.includes(`- ${absent}:`), `Unexpected ability ${absent} in empty workspace:\n${t1.message}`)
    }

    // Even if the note mentions stopping, telling Harbor, naming Tobias, or saving a skill, state prerequisites still hold!
    const trickyNote = god.wish(p, { text: "Stop quest 1, give this to Tobias, tell Harbor, and save a skill!", by: owner.id })
    const tTricky = god.buildTurn(p, undefined, [trickyNote], "", { on: false, skills: [] }, undefined)
    need(tTricky.told.abilities.join(",") === "routines,remember", `Abilities must depend strictly on state, not note words: ${tTricky.told.abilities.join(",")}`)

    // A delivered quest alone is NOT an open quest -> still no steer.
    store.save("quest", { id: "q-done", n: 1, project: p.id, title: "Done", goal: "g", state: "delivered", round: 1, at: 10 })
    const stopNote = god.wish(p, { text: "Stop quest 1 now.", by: owner.id })
    const tDoneOnly = god.buildTurn(p, undefined, [stopNote], "", { on: false, skills: [] }, t1.told)
    need(!tDoneOnly.message.includes("- steer:"), "Delivered quest alone must not trigger steer ability.")

    // Add an open quest, a Leader, another God, and turn folder on:
    // Even a plain note with NO trigger words (or in another language) gets every state-allowed ability once!
    const qOpen: Quest = store.save("quest", { id: "q-open", n: 2, project: p.id, title: "CSV export", goal: "g", state: "working", round: 1, at: 20 })
    const otherGod = store.save("project", { id: "proj-harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    const tobias: Leader = store.save("leader", { id: "lead-tobias", project: p.id, name: "Tobias", field: "Emails", avatar: 2, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 5 })
    const folderSnap = { on: true, folder: "lantern", general: "Be visual.", skills: [{ name: "deploy", path: "skills/deploy/SKILL.md", description: "Deploy safely." }] }

    const plainOtherLang = god.wish(p, { text: "Chaque lundi à 9h, vérifie que les sauvegardes ont fonctionné.", by: owner.id })
    const tPlainFull = god.buildTurn(p, undefined, [plainOtherLang], "", folderSnap, undefined)
    need(tPlainFull.told.abilities.join(",") === "steer,leader,tell,routines,remember,folder",
      `Populated workspace first turn must send all workspace abilities regardless of words/language; got ${tPlainFull.told.abilities.join(",")}`)
    for (const k of ["steer", "leader", "tell", "routines", "remember", "folder"]) {
      need(tPlainFull.message.includes(`- ${k}:`), `State-allowed ability "${k}" must be sent without trigger words:\n${tPlainFull.message}`)
    }

    // Turn 2 after t1 (minimal state) now has open quest, Leader, other God, folder -> newly possible abilities appear ONCE!
    const t2 = god.buildTurn(p, undefined, [plainOtherLang], "", folderSnap, t1.told)
    need(!t2.full && t2.message.startsWith("New notes."), "Later turn with told must use delta form.")
    for (const k of ["steer", "leader", "tell", "folder"]) {
      need(t2.message.includes(`- ${k}:`), `Newly possible ability "${k}" missing on turn 2:\n${t2.message}`)
    }
    for (const k of ["routines", "remember"]) {
      need(!t2.message.includes(`- ${k}:`), `Already-told ability "${k}" must not repeat on turn 2:\n${t2.message}`)
    }
    need(t2.message.includes("Instructions from the folder:") && t2.message.includes("Be visual."),
      `Changed folder instructions must appear on turn 2:\n${t2.message}`)

    // Turn 3 with NO state changes -> ONLY short reminder + open notes, NO abilities repeated!
    const t3 = god.buildTurn(p, undefined, [note1], "", folderSnap, t2.told)
    need(!t3.full, "Turn 3 must use delta form.")
    need(!t3.message.includes("Abilities:") && !t3.message.includes("Instructions from the folder:") && !t3.message.includes("Changed quests:")
      && !t3.message.includes("Memory changes:") && !t3.message.includes("Routine changes:") && !t3.message.includes("Leader changes:")
      && !t3.message.includes("Other Gods changes:") && !t3.message.includes("The owner about models:"),
      `Unchanged turn 3 sent extra sections:\n${t3.message}`)
    need(t3.message.includes("Open notes (handle every one):"), "Turn 3 must include open notes.")
    need(t3.message.length < 220, `Unchanged later turn should be tiny, got ${t3.message.length} chars:\n${t3.message}`)

    const t3Repeat = god.buildTurn(p, undefined, [plainOtherLang], "", folderSnap, t2.told)
    need(!t3Repeat.message.includes("Abilities:"), `Already-told abilities must not repeat:\n${t3Repeat.message}`)
    void tobias

    // 5. Later turn changes: quest change, memory add & forget, routine add & remove, leader add & archive, other God archive, routing set & clear, instructions change & clear.
    const leader: Leader = store.save("leader", { id: "lead-1", project: p.id, name: "Mira", field: "Billing", avatar: 1, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 10 })
    const habit = setHabit({ project: p.id, text: "Check queue", tz: "UTC", when: { days: [1, 2, 3, 4, 5], at: "09:00" } }, owner.id)
    store.save("project", {
      ...store.get("project", p.id)!,
      memory: [{ id: "m1", text: "Deploy on Tuesdays.", from: "the owner", at: 10 }],
      routing: "Use opus for hard quests.",
    })
    store.save("quest", { ...qOpen, state: "push?", built: "Built CSV export." })

    const t4 = god.buildTurn(store.get("project", p.id)!, undefined, [note1], "", {
      ...folderSnap,
      general: "Be extra visual.",
    }, t3.told)
    need(t4.message.includes("2. CSV export: push? (The Angel passed this quest and it is ready. Check the proof and press Add it to the project.) — Built CSV export."), `Changed quest missing:\n${t4.message}`)
    need(!t4.message.includes("1. Done:"), `Unchanged quest resent:\n${t4.message}`)
    need(t4.message.includes("Deploy on Tuesdays."), `Added memory missing:\n${t4.message}`)
    need(t4.message.includes("Check queue"), `Added routine missing:\n${t4.message}`)
    need(t4.message.includes("Mira (Billing)"), `Added leader missing:\n${t4.message}`)
    need(t4.message.includes("Use opus for hard quests."), `Added routing missing:\n${t4.message}`)
    need(t4.message.includes("Be extra visual."), `Changed instructions missing:\n${t4.message}`)

    // Now forget memory, remove routine, archive leader, archive other God, clear routing, clear instructions -> all removals must be said!
    store.save("project", { ...store.get("project", p.id)!, memory: [], routing: "" })
    removeHabit(habit.id)
    store.save("leader", { ...leader, archived: Date.now() })
    store.save("project", { ...otherGod, archived: Date.now() })

    const t5 = god.buildTurn(store.get("project", p.id)!, undefined, [note1], "", { on: true, folder: "lantern", skills: [] }, t4.told)
    need(t5.message.includes("Forgotten: Deploy on Tuesdays."), `Forgotten memory not reported:\n${t5.message}`)
    need(t5.message.includes("Removed:") && t5.message.includes("Check queue"), `Removed routine not reported:\n${t5.message}`)
    need(t5.message.includes("Removed: Mira (Billing)"), `Removed leader not reported:\n${t5.message}`)
    need(t5.message.includes("Removed: Harbor"), `Removed other God not reported:\n${t5.message}`)
    need(t5.message.includes("(cleared)"), `Cleared routing not reported:\n${t5.message}`)
    need(t5.message.includes("Instructions from the folder:") && t5.message.includes("cleared"), `Cleared instructions not reported:\n${t5.message}`)

    // 6. Full resend when told is missing (legacy thread or after miss/unreadable answer).
    const tFullAgain = god.buildTurn(store.get("project", p.id)!, undefined, [note1], "", folderSnap, undefined as RunTold | undefined)
    need(tFullAgain.full === true && tFullAgain.message.startsWith(prompts.GOD) && tFullAgain.message.includes('Workspace "Lantern"'),
      "Missing told must trigger full resend.")

    // 7. Rooms: no instructions, no skill names, no plans, no folder slug, no memory, no routines, no routing; room ability present once.
    const room = store.save("room", { id: "r-guest", name: "Shared Hall", owner: owner.id, members: [owner.id, guest.id], gods: [p.id], at: 100 })
    store.save("project", {
      ...store.get("project", p.id)!,
      memory: [{ id: "m-priv", text: "OWNER_SECRET_FACT", from: "the owner", at: 100 }],
      routing: "OWNER_SECRET_ROUTING",
    })
    setHabit({ project: p.id, text: "OWNER_SECRET_HABIT", tz: "UTC", when: { days: [1], at: "08:00" } }, owner.id)
    const roomNote = god.wish(p, { text: "Remember that guests love dark mode", by: guest.id, room: room.id })

    const r1 = god.buildTurn(store.get("project", p.id)!, room.id, [roomNote], "", folderSnap, undefined)
    need(r1.message.includes("- room:") && r1.told.abilities.includes("room"), `Room turn 1 missing room ability:\n${r1.message}`)
    need(r1.message.includes("Folder files only: this turn may not read or save files in the folder (saving is not allowed in rooms)."),
      `Room guest turn missing folder-files-only restriction:\n${r1.message}`)
    need(!r1.message.includes('go into "remember"'), `Room guest turn must not mention remember:\n${r1.message}`)
    for (const secret of ["Be visual.", "deploy", "Deploy safely.", "OWNER_SECRET_FACT", "OWNER_SECRET_ROUTING", "OWNER_SECRET_HABIT", "folder lantern", "- folder:", "- remember:", "- routines:", "Instructions from the folder:"]) {
      need(!r1.message.includes(secret), `Room turn 1 leaked "${secret}":\n${r1.message}`)
    }
    const r2 = god.buildTurn(store.get("project", p.id)!, room.id, [roomNote], "", { ...folderSnap, general: "CHANGED_PRIVATE_INST" }, r1.told)
    need(!r2.message.includes("- room:") && !r2.message.includes("CHANGED_PRIVATE_INST"), `Room turn 2 repeated room ability or leaked changed instructions:\n${r2.message}`)

    // Owner in a room (no guest note) asking to remember a fact: memory stays unseen, but remember ability IS sent and apply() stores it!
    const ownerRoomNote = god.wish(p, { text: "Remember that support emails include the status link.", by: owner.id, room: room.id })
    const rOwner = god.buildTurn(store.get("project", p.id)!, room.id, [ownerRoomNote], "", folderSnap, r1.told)
    need(rOwner.message.includes("- remember:") && rOwner.told.abilities.includes("remember"),
      `Owner room turn asking to remember must get remember ability:\n${rOwner.message}`)
    need(rOwner.message.includes('Folder files only: this turn may not read or save files in the folder (saving is not allowed in rooms). Plain lasting facts still go into "remember".'),
      `Owner room turn must clarify folder files only and remember still works:\n${rOwner.message}`)
    for (const secret of ["Be visual.", "OWNER_SECRET_FACT", "OWNER_SECRET_ROUTING", "OWNER_SECRET_HABIT", "- folder:", "- routines:"]) {
      need(!rOwner.message.includes(secret), `Owner room turn leaked "${secret}":\n${rOwner.message}`)
    }
    const fakeRun = { server: "local", thread: "thr-room", link: "t3://test/thr-room", model: models.god, started: Date.now() }
    god.apply(store.get("project", p.id)!, room.id, [ownerRoomNote], {
      reply: "Remembered.",
      asks: false,
      notes: [{ id: ownerRoomNote.id.slice(-6), became: "answer" }],
      remember: ["Support emails must include the status page link."],
    }, fakeRun)
    need((store.get("project", p.id)!.memory ?? []).some(m => m.text.includes("status page link")),
      "Owner fact remembered in a room must be stored in project.memory.")

    // Path normalization for stray god/<ws>/skills/<k>/SKILL.md and refused-save reply suppression.
    need(god.normalizeSavePath("god/lantern/skills/release/SKILL.md") === "skills/release/SKILL.md", "Expected god/<ws>/skills/<k>/SKILL.md to normalize.")
    need(god.normalizeSavePath("god/skills/release/SKILL.md") === "skills/release/SKILL.md", "Expected god/skills/<k>/SKILL.md to normalize.")
    need(god.normalizeSavePath("../escape.md") === "../escape.md", "Escape path must not be normalized away.")

    const badSaveNote = god.wish(p, { text: "Remember how we do releases.", by: owner.id })
    const badRun = { server: "local", thread: "thr-bad-save", link: "t3://test/thr-bad-save", model: models.god, started: Date.now() }
    god.apply(store.get("project", p.id)!, undefined, [badSaveNote], {
      reply: "Saved in ../escape.md.",
      asks: false,
      notes: [{ id: badSaveNote.id.slice(-6), became: "answer" }],
      save: [{ file: "../escape.md", text: "nope", why: "Bad path" }],
    }, badRun)
    const badMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(badSaveNote.id))
    need(badMsgs.some(m => m.id.startsWith("save-refused-")), "Refused save must emit refusal notice.")
    need(!badMsgs.some(m => m.text.includes("Saved in")), `Refused save must never stand beside a Saved reply: ${JSON.stringify(badMsgs)}`)

    // A turn that may not save (routine, another God, room, folder off) is told so (folder files only, remember still works, no quest for saves) and is not offered saving.
    const activeHarbor = store.save("project", { id: "proj-harbor-2", name: "Harbor2", url: "https://example.invalid/h2.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    const habitTurnNote = god.wish(p, { text: "Check release queue.", by: owner.id, habit: "hab-test" })
    const tHabitFull = god.buildTurn(store.get("project", p.id)!, undefined, [habitTurnNote], "", folderSnap, undefined)
    need(!tHabitFull.message.includes("- folder:") && !tHabitFull.told.abilities.includes("folder"), `Routine first turn must not be offered folder:\n${tHabitFull.message}`)
    need(tHabitFull.message.includes('Folder files only: this turn may not save files in the folder (routine notes cannot save). Plain lasting facts still go into "remember".')
      && tHabitFull.message.includes("answer that the owner must ask for it, not by posting a quest."),
      `Routine first turn must state folder-files-only, remember still works, and not to post a quest:\n${tHabitFull.message}`)
    const tHabitDelta = god.buildTurn(store.get("project", p.id)!, undefined, [habitTurnNote], "", folderSnap, t2.told)
    need(!tHabitDelta.message.includes("- folder:")
      && tHabitDelta.message.includes('Folder files only: this turn may not save files in the folder (routine notes cannot save). Plain lasting facts still go into "remember".')
      && tHabitDelta.message.includes("not by posting a quest."),
      `Routine later turn must state folder-files-only, remember still works, and not to post a quest:\n${tHabitDelta.message}`)

    // Owner turn right after a routine first turn (which didn't offer folder) DOES receive the folder ability once.
    const tOwnerAfterHabit = god.buildTurn(store.get("project", p.id)!, undefined, [note1], "", folderSnap, tHabitFull.told)
    need(tOwnerAfterHabit.message.includes("- folder:") && !tOwnerAfterHabit.message.includes("may not save"),
      `Owner turn after routine first turn must be offered folder:\n${tOwnerAfterHabit.message}`)

    const otherGodTurnNote = god.wish(p, { text: "How do you release?", by: activeHarbor.id })
    const tOtherGod = god.buildTurn(store.get("project", p.id)!, undefined, [otherGodTurnNote], "", folderSnap, undefined)
    need(!tOtherGod.message.includes("- folder:") && !tOtherGod.told.abilities.includes("folder"), `Other God turn must not be offered folder:\n${tOtherGod.message}`)
    need(tOtherGod.message.includes('Folder files only: this turn may not read or save files in the folder (notes from another God cannot save). Plain lasting facts still go into "remember".')
      && tOtherGod.message.includes("answer that the owner must ask for it, not by posting a quest."),
      `Other God turn must state folder-files-only, remember still works, and not to post a quest:\n${tOtherGod.message}`)

    // godSaveRefused for forbidden turns leaks no folder paths or workspace slug.
    const forbiddenRefusePrompt = prompts.godSaveRefused([{ path: "", error: "notes from another God cannot save" }], ["[123456] The God of Harbor: hi"], undefined, { forbidden: true, canRemember: true })
    need(!forbiddenRefusePrompt.includes("skills/<k>/SKILL.md") && !forbiddenRefusePrompt.includes("god/INSTRUCTIONS.md") && forbiddenRefusePrompt.includes('Do not include "save"') && forbiddenRefusePrompt.includes('go into "remember"'),
      `Unexpected forbidden godSaveRefused prompt:\n${forbiddenRefusePrompt}`)

    // If a non-saving turn (or malformed save) claims a save anyway, reply is suppressed and one plain refusal line is posted.
    const habitSaveRun = { server: "local", thread: "thr-hab-save", link: "t3://test/thr-hab-save", model: models.god, started: Date.now() + 1 }
    god.apply(store.get("project", p.id)!, undefined, [habitTurnNote], {
      reply: "Saved in skills/release/SKILL.md.",
      asks: false,
      notes: [{ id: habitTurnNote.id.slice(-6), became: "answer" }],
      save: [{ file: "skills/release/SKILL.md", text: "nope", why: "Routine save" }],
    }, habitSaveRun)
    const habitSaveMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(habitTurnNote.id))
    need(habitSaveMsgs.some(m => m.text === "Not saved to the folder: routine notes cannot save."), `Expected plain routine refusal line: ${JSON.stringify(habitSaveMsgs)}`)
    need(!habitSaveMsgs.some(m => m.text.includes("Saved in")), `Routine refusal must never stand beside a Saved reply: ${JSON.stringify(habitSaveMsgs)}`)

    const godSaveRun = { server: "local", thread: "thr-god-save", link: "t3://test/thr-god-save", model: models.god, started: Date.now() + 2 }
    god.apply(store.get("project", p.id)!, undefined, [otherGodTurnNote], {
      reply: "Saved in god/INSTRUCTIONS.md.",
      asks: false,
      notes: [{ id: otherGodTurnNote.id.slice(-6), became: "answer" }],
      save: [{ file: "god/INSTRUCTIONS.md", add: "bad\n", why: "Other God save" }],
    }, godSaveRun)
    const harborBack = store.all("message").filter(m => m.project === activeHarbor.id && m.by === p.id && m.back)
    need(harborBack.some(m => m.text.includes("Not saved to the folder: notes from another God cannot save.")) && !harborBack.some(m => m.text.includes("Saved in")),
      `Answer back to another God must carry refusal, not false Saved claim: ${JSON.stringify(harborBack)}`)

    const malformedSaveNote = god.wish(p, { text: "Remember release steps.", by: owner.id })
    const malformedRun = { server: "local", thread: "thr-malformed", link: "t3://test/thr-malformed", model: models.god, started: Date.now() + 3 }
    god.apply(store.get("project", p.id)!, undefined, [malformedSaveNote], {
      reply: "Saved in skills/release/SKILL.md.",
      asks: false,
      notes: [{ id: malformedSaveNote.id.slice(-6), became: "answer" }],
      save: { file: "skills/release/SKILL.md", text: "not an array" },
    }, malformedRun)
    const malformedMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(malformedSaveNote.id))
    need(malformedMsgs.some(m => m.id.startsWith("save-bad-") && m.text.includes("Not saved")), `Malformed save must emit plain refusal line: ${JSON.stringify(malformedMsgs)}`)
    need(!malformedMsgs.some(m => m.text.includes("Saved in")), `Malformed save must never stand beside a Saved reply: ${JSON.stringify(malformedMsgs)}`)

    // Carried fixable refusals (invalid SKILL.md, missing text) emit Not saved after the second answer when omitted.
    const carriedSkillNote = god.wish(p, { text: "Save deploy skill.", by: owner.id })
    const carriedStarted = Date.now() + 4
    const carriedSkillRun = {
      server: "local", thread: "thr-carried-skill", link: "t3://test/thr-carried-skill", model: models.god, started: carriedStarted,
      turn: {
        notes: [carriedSkillNote.id],
        started: carriedStarted,
        reads: 0,
        saveRetries: 1,
        done: {},
        refused: [
          { path: "skills/deploy/SKILL.md", error: "SKILL.md front matter must include a description." },
          { path: "god/INSTRUCTIONS.md", error: "Save needs add, text, or old and new.", malformed: true },
        ],
      },
    }
    god.apply(store.get("project", p.id)!, undefined, [carriedSkillNote], {
      reply: "Saved both files.",
      asks: false,
      notes: [{ id: carriedSkillNote.id.slice(-6), became: "answer" }],
    }, carriedSkillRun)
    const carriedSkillMsgs = store.all("message").filter(m => m.project === p.id && m.from === "god" && m.id.includes(carriedSkillNote.id))
    need(carriedSkillMsgs.some(m => m.text === "Not saved (skills/deploy/SKILL.md): SKILL.md front matter must include a description."),
      `Expected carried invalid SKILL.md Not saved line: ${JSON.stringify(carriedSkillMsgs)}`)
    need(carriedSkillMsgs.some(m => m.text === "Not saved (god/INSTRUCTIONS.md): Save needs add, text, or old and new."),
      `Expected carried missing text Not saved line: ${JSON.stringify(carriedSkillMsgs)}`)

    // Guest view of messages and projects strips `saved`, `done`, and `turns`.
    const gScope = rooms.scope({ id: guest.id, owner: false, session: "s" })
    const gMsg = rooms.guest(gScope, "message", {
      id: "m-room-1", project: p.id, room: room.id, from: "god", text: "Hi", at: Date.now(),
      saved: [{ path: "skills/deploy/SKILL.md", id: "save-1", pushed: true }],
      done: { saveKeys: ["abc"], tell: [{ god: "Harbor", text: "secret" }] },
    })
    need(gMsg && !("saved" in gMsg) && !("done" in gMsg), "rooms.guest must strip Message.saved and Message.done.")
    const gProj = rooms.guest(gScope, "project", {
      ...store.get("project", p.id)!,
      turns: { owner: { notes: [note1.id], started: 1, reads: 1, saveRetries: 0, done: { tell: [{ god: "Harbor", text: "secret" }] }, refused: [] } },
    })
    need(gProj && !("turns" in gProj), "rooms.guest must strip Project.turns.")

    // 8. Chat SavedLine rendering: links to #folder/<path>, shows "waits for GitHub" until pushed, and "Not saved" on error.
    const { SavedLine } = await import("../../src/web/game/chat.tsx")
    const pendingHtml = renderToStaticMarkup(createElement(SavedLine, {
      saved: [{ path: "skills/release/SKILL.md", id: "s1" }],
    }))
    need(pendingHtml.includes('href="#folder/skills/release/SKILL.md"') && pendingHtml.includes("Saved in ") && pendingHtml.includes("waits for GitHub"),
      `Unexpected pending SavedLine markup: ${pendingHtml}`)
    const pushedHtml = renderToStaticMarkup(createElement(SavedLine, {
      saved: [{ path: "god/lantern/INSTRUCTIONS.md", id: "s2", pushed: true }],
    }))
    need(pushedHtml.includes('href="#folder/god/lantern/INSTRUCTIONS.md"') && !pushedHtml.includes("waits for GitHub"),
      `Unexpected pushed SavedLine markup: ${pushedHtml}`)
    const errHtml = renderToStaticMarkup(createElement(SavedLine, {
      saved: [{ path: "god/lantern/INSTRUCTIONS.md", id: "s3", error: "Could not find the passage." }],
    }))
    need(errHtml.includes("Not saved (god/lantern/INSTRUCTIONS.md): Could not find the passage.") && !errHtml.includes("Saved in "),
      `Unexpected failed SavedLine markup: ${errHtml}`)

    // 9. `cut` ability gating (state-only: folder on + may read + cut-a-wish skill present), CUT_FORM, questEntries campaign tag, and campaign prompts.
    const folderWithCut = {
      ...folderSnap,
      skills: [...folderSnap.skills, { name: "cut-a-wish", path: "skills/cut-a-wish/SKILL.md", description: "Cut multi-part wishes." }],
    }
    const plainNote = god.wish(p, { text: "Fix the typo.", by: owner.id })
    const tCutOn = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", folderWithCut, undefined)
    need(tCutOn.told.abilities.includes("cut") && tCutOn.message.includes("- cut:") && tCutOn.message.includes('skills/cut-a-wish/SKILL.md'),
      `Owner turn with folder on and cut-a-wish skill must offer cut:\n${tCutOn.message}`)
    // Not offered when skill is missing, folder is off, in a room, for a guest, for another God, or in a wake turn.
    const tCutNoSkill = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", folderSnap, undefined)
    need(!tCutNoSkill.told.abilities.includes("cut") && !tCutNoSkill.message.includes("- cut:"), "cut must not be offered without cut-a-wish skill.")
    const tCutFolderOff = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", { on: false, skills: folderWithCut.skills }, undefined)
    need(!tCutFolderOff.told.abilities.includes("cut") && !tCutFolderOff.message.includes("- cut:"), "cut must not be offered when folder is off.")
    const tCutRoomOwner = god.buildTurn(store.get("project", p.id)!, room.id, [ownerRoomNote], "", folderWithCut, undefined)
    need(!tCutRoomOwner.told.abilities.includes("cut") && !tCutRoomOwner.message.includes("- cut:"), "cut must not be offered in rooms (owner).")
    const tCutRoomGuest = god.buildTurn(store.get("project", p.id)!, room.id, [roomNote], "", folderWithCut, undefined)
    need(!tCutRoomGuest.told.abilities.includes("cut") && !tCutRoomGuest.message.includes("- cut:"), "cut must not be offered in rooms (guest).")
    const directGuestNote = god.wish(p, { text: "Build part A and part B.", by: guest.id })
    const tCutGuest = god.buildTurn(store.get("project", p.id)!, undefined, [directGuestNote], "", folderWithCut, undefined)
    need(!tCutGuest.told.abilities.includes("cut") && !tCutGuest.message.includes("- cut:"), "cut must not be offered to guests.")
    const tCutOtherGod = god.buildTurn(store.get("project", p.id)!, undefined, [otherGodTurnNote], "", folderWithCut, undefined)
    need(!tCutOtherGod.told.abilities.includes("cut") && !tCutOtherGod.message.includes("- cut:"), "cut must not be offered to another God.")
    // Offered once on delta turn when cut-a-wish skill appears later, and never repeated.
    const tCutDelta = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", folderWithCut, tCutNoSkill.told)
    need(tCutDelta.message.includes("- cut:") && tCutDelta.told.abilities.includes("cut"), "cut must appear on delta turn when skill becomes present.")
    const tCutDelta2 = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", folderWithCut, tCutDelta.told)
    need(!tCutDelta2.message.includes("- cut:"), "cut must not repeat once told.")

    // CUT_FORM appears in godRead ONLY when cutForm is true.
    const readWithCut = prompts.godRead("=== skills/cut-a-wish/SKILL.md ===\nbody", ["[aaaaaa] Alex: hi"], false, undefined, { cutForm: true })
    const readWithoutCut = prompts.godRead("=== skills/deploy/SKILL.md ===\nbody", ["[aaaaaa] Alex: hi"], false, undefined)
    need(readWithCut.includes(prompts.CUT_FORM), "godRead with cutForm:true must include CUT_FORM.")
    need(!readWithoutCut.includes(prompts.CUT_FORM), "godRead without cutForm must not include CUT_FORM.")

    // questEntries names campaign outside rooms ([Inbox 2 of 2]) and hides it in rooms.
    const cId = "camp-test-1"
    store.save("quest", { id: "q-camp-1", n: 20, project: p.id, title: "Inbox: answer", goal: "g1", state: "working", round: 1, at: 50, campaign: { id: cId, name: "Inbox", order: 1 } })
    store.save("quest", { id: "q-camp-2", n: 21, project: p.id, title: "Inbox: undo", goal: "g2", state: "planning", round: 1, at: 51, campaign: { id: cId, name: "Inbox", order: 2 } })
    const tWithCamp = god.buildTurn(store.get("project", p.id)!, undefined, [plainNote], "", folderWithCut, undefined)
    need(tWithCamp.message.includes("20. Inbox: answer [Inbox 1 of 2]:") && tWithCamp.message.includes("21. Inbox: undo [Inbox 2 of 2]:"),
      `questEntries must include campaign label outside rooms:\n${tWithCamp.message}`)
    store.save("quest", { id: "q-camp-room", n: 22, project: p.id, room: room.id, title: "Room part", goal: "g3", state: "working", round: 1, at: 52, campaign: { id: "camp-r", name: "SecretCamp", order: 1 } })
    const tRoomCamp = god.buildTurn(store.get("project", p.id)!, room.id, [roomNote], "", folderWithCut, undefined)
    need(!tRoomCamp.message.includes("[SecretCamp"), `questEntries must not include campaign label in rooms:\n${tRoomCamp.message}`)

    // Non-campaign quests get exact same Leader, Replan, Party and Judge prompts; campaign quests isolate ownWords and add Campaign block.
    const questsMod = await import("../../src/quests.ts")
    const normalQ: Quest = { id: "q-norm", n: 30, project: p.id, title: "Normal", goal: "Goal one", words: ["User word A", "Build on quest 20"], state: "working", round: 1, at: 60 }
    const campQ: Quest = { id: "q-cpart", n: 31, project: p.id, title: "Part one", goal: "Goal part one", words: ["Build on quest 20 and also do part two"], whole: 1, campaign: { id: "c-p", name: "Big", order: 1 }, state: "working", round: 1, at: 61 }
    const campPeer = { n: 32, title: "Part two", order: 2, state: "planning" as const }
    const sampleTask = { id: "q-cpart-1", quest: campQ.id, n: 1, title: "Do part one", brief: "Implement part one", role: "builder" as const, done_means: "ok", after: [], state: "waiting" as const, tries: 0 }
    need(prompts.wishesOf(normalQ).length === 3, "Normal quest wishesOf must include goal + all words.")
    need(prompts.wishesOf(campQ).length === 1 && prompts.wishesOf(campQ)[0]!.text === "Goal part one", "Campaign quest wishesOf must skip whole words.")
    need(questsMod.buildsOnNumbers(normalQ).join(",") === "20", "Normal quest buildsOnNumbers reads words.")
    need(questsMod.buildsOnNumbers(campQ).length === 0, "Campaign quest buildsOnNumbers must ignore whole words.")
    const normLeader = prompts.leader(p, normalQ, { brief: "B", tavern: "", files: "" })
    need(normLeader.includes("\nWords:\n") && !normLeader.includes("Campaign:") && !normLeader.includes("The person's own words:"), "Normal Leader prompt must stay unchanged.")
    const campLeader = prompts.leader(p, campQ, { brief: "B", tavern: "", files: "", campaignPeers: [campPeer] })
    need(campLeader.includes("Campaign:") && campLeader.includes('part 1 of 2 in campaign "Big"') && campLeader.includes("Quest 32: Part two (planning)") && campLeader.includes("Plan ONLY this quest's goal.") && campLeader.includes("orientation only") && !campLeader.includes("The person's own words:"),
      `Unexpected campaign Leader prompt:\n${campLeader}`)
    const campParty = prompts.party(p, campQ, sampleTask, { base: "origin/ichor/q31", branch: "ichor/q31-1", before: [], files: "", campaignPeers: [campPeer] })
    need(campParty.includes("Campaign:") && campParty.includes("Part two") && !campParty.includes("also do part two"),
      `Campaign Party prompt must list other titles without whole wish:\n${campParty}`)
    const normJudge = prompts.judge(p, normalQ, { tasks: [], files: "" })
    need(!normJudge.includes("Campaign:") && normJudge.includes("2. User word A"), "Normal Judge prompt must stay unchanged.")
    const campJudge = prompts.judge(p, campQ, { tasks: [], files: "", campaignPeers: [campPeer] })
    need(campJudge.includes("Campaign:") && campJudge.includes("no finding") && !campJudge.includes("also do part two"),
      `Campaign Judge prompt must scope to part and skip whole words:\n${campJudge}`)

    // add() keeps `whole` accurate when trimming words past 30.
    const trimQ = store.save("quest", {
      id: "q-trim", n: 40, project: p.id, title: "Trim", goal: "Goal trim",
      words: ["Whole 1", "Whole 2", ...Array.from({ length: 28 }, (_, i) => `Add ${i + 1}`)],
      whole: 2, campaign: { id: "c-t", name: "Trim", order: 1 }, state: "posted", round: 1, at: 70,
    })
    const afterAdd1 = questsMod.add(trimQ, "Add 29")
    need(afterAdd1.words?.length === 30 && afterAdd1.whole === 1 && prompts.ownWords(afterAdd1).length === 29 && prompts.ownWords(afterAdd1)[0] === "Add 1",
      `Expected whole=1 after 1 word dropped: whole=${afterAdd1.whole} len=${afterAdd1.words?.length}`)
    const afterAdd2 = questsMod.add(afterAdd1, "Add 30")
    need(afterAdd2.words?.length === 30 && afterAdd2.whole === undefined && prompts.ownWords(afterAdd2).length === 30 && prompts.ownWords(afterAdd2)[0] === "Add 1",
      `Expected whole=undefined after 2nd whole word dropped: whole=${afterAdd2.whole}`)
  }

  console.log("All God prompt checks passed (400 fixed limit, 700 abilities limit, 1,500 folder budget & line cuts, FIRST_INSTRUCTIONS vs blocks.ts, state-based abilities, cut gating & CUT_FORM, campaign prompts, delta turns, removals, full resend, rooms isolation).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
