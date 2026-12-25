/**
 * Checks for the really small God prompt, single-ability lines, 1,500-char folder budget,
 * delta later turns, full resend after a miss/unreadable answer, rooms isolation,
 * FIRST_INSTRUCTIONS vs src/blocks.ts, and the Saved-in chat line.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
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
  // Keep docs/god-prompt.md Quest 49 Task 2 reported ability-line total in sync with abilitiesText(ABILITIES_ORDER).length.
  const godPromptDoc = readFileSync(resolve(import.meta.dir, "../../docs/god-prompt.md"), "utf8")
  const q49Sec = godPromptDoc.match(/## Quest 49 Task 2[^\n]*\n([\s\S]*?)(?=\n## |\s*$)/)?.[1]
  need(q49Sec, "docs/god-prompt.md is missing the 'Quest 49 Task 2' section.")
  const docAbilMatch = q49Sec.match(/all 7\s+`ABILITIES`\s+lines combined[^=\n]*=\s*\*\*(\d+)\*\*\s*characters/i)
  need(docAbilMatch, "docs/god-prompt.md 'Quest 49 Task 2' section is missing the total character count of all 7 ABILITIES lines.")
  const docAbilLen = Number(docAbilMatch[1])
  need(docAbilLen === allAbilities.length,
    `docs/god-prompt.md 'Quest 49 Task 2' says all 7 ABILITIES lines are ${docAbilLen} chars, but abilitiesText(ABILITIES_ORDER).length is ${allAbilities.length}.`)
  need(prompts.GOD.includes('"asks":false'), "GOD fixed prompt must include asks field.")
  need(/repeat plans/i.test(prompts.GOD), "GOD fixed prompt must include repeat plans rule.")
  need(prompts.ABILITIES.folder.includes("skills/<k>/SKILL.md") && !prompts.ABILITIES.folder.includes("god/[<ws>/]INSTRUCTIONS.md|skills"),
    `ABILITIES.folder must keep skills/<k>/SKILL.md unmistakable: ${prompts.ABILITIES.folder}`)
  need(prompts.ABILITIES.leader.includes('"leader":"Name"'), `ABILITIES.leader must describe leader field: ${prompts.ABILITIES.leader}`)
  need(prompts.ABILITIES.steer.includes('"next":N') && prompts.ABILITIES.steer.includes('"steer"'),
    `ABILITIES.steer must describe steer and next:N for own-topic additions: ${prompts.ABILITIES.steer}`)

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

    // 9. Addition notes (Message.about), formatNotes, quests[].next campaign linking, invalid next, and cross-workspace/room guards.
    const aboutNote = god.wish(p, { text: "Also add an overdue invoice alert in Slack.", by: owner.id, about: qOpen.id })
    need(aboutNote.about === qOpen.id, "wish() must persist Message.about")
    const formattedAbout = god.formatNotes(p, undefined, [aboutNote])
    need(formattedAbout.length === 1 && formattedAbout[0]!.includes(`addition to quest ${qOpen.n}`),
      `formatNotes must show addition to quest N: ${JSON.stringify(formattedAbout)}`)

    // Invalid next (wrong workspace or nonexistent quest) still creates a normal quest without campaign so words are never lost.
    const otherProj = store.save("project", { id: "proj-other-next", name: "OtherNext", url: "https://example.invalid/other.git", branch: "main", rule: "any", servers: [], push: "ask", models })
    const otherQuest = store.save("quest", { id: "q-other-ws", n: 777, project: otherProj.id, title: "Foreign", goal: "g", state: "working", round: 1, at: 100 })
    const badNextNote = god.wish(p, { text: "Add export filters.", by: owner.id })
    god.apply(store.get("project", p.id)!, undefined, [badNextNote], {
      reply: "Posted.",
      asks: false,
      notes: [{ id: badNextNote.id.slice(-6), became: "quest" }],
      quests: [{ title: "Export filters", goal: "Add export filters.", next: otherQuest.n, notes: [badNextNote.id.slice(-6)] }],
    }, { server: "local", thread: "thr-bad-next", link: "t3://test/thr-bad-next", model: models.god, started: Date.now() + 10 })
    const madeNormal = store.all("quest").find(q => q.project === p.id && q.title === "Export filters")
    need(madeNormal && !madeNormal.campaign && !store.get("quest", otherQuest.id)?.campaign,
      `Invalid/cross-workspace next must make a normal quest without touching foreign quest: ${JSON.stringify(madeNormal)}`)

    // Room guard: a room note with next pointing to a non-room quest must NOT link campaigns across rooms.
    const roomNextNote = god.wish(p, { text: "Add room theme.", by: owner.id, room: room.id })
    god.apply(store.get("project", p.id)!, room.id, [roomNextNote], {
      reply: "Posted.",
      asks: false,
      notes: [{ id: roomNextNote.id.slice(-6), became: "quest" }],
      quests: [{ title: "Room theme", goal: "Add room theme.", next: qOpen.n, notes: [roomNextNote.id.slice(-6)] }],
    }, { server: "local", thread: "thr-room-next", link: "t3://test/thr-room-next", model: models.god, started: Date.now() + 11 })
    const madeRoomNormal = store.all("quest").find(q => q.project === p.id && q.title === "Room theme")
    need(madeRoomNormal && !madeRoomNormal.campaign && !store.get("quest", qOpen.id)?.campaign,
      `Room note with non-room next must not link across room boundary: ${JSON.stringify(madeRoomNormal)}`)
  }

  console.log("All God prompt checks passed (400 fixed limit, 700 abilities limit, 1,500 folder budget & line cuts, FIRST_INSTRUCTIONS vs blocks.ts, state-based abilities, delta turns, removals, full resend, rooms isolation).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
