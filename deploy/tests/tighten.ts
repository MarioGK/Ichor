/**
 * Unit tests for memory and God's folder instruction tightening (src/tighten.ts, src/care.ts, src/suggest.ts):
 * - Protected sentences: said:true, owner chat messages (incl. Portuguese, diacritics, smart quotes, final marks, >=4 words),
 *   word-boundary checks, exclusion of guest/another God/habit/back/god messages, and folder-page owner commits
 * - Doubles where one copy survives (allowed) vs dropping both copies (blocked with "rule" card)
 * - Edits that do not match once (0 or 2+ occurrences) and unknown files ignored
 * - Half-length guard for files and half-notes guard for memory
 * - Max 3 "rule" cards, never repeating a refused rule, secret rejection, plain old -> new changes, memory/instruction overlap note
 * - Memory "rule" card execution via suggest.answer("do"), refusal when old text changed, and undo via care.undo()
 * - Shared god/INSTRUCTIONS.md ownership (oldest non-archived workspace)
 * - Prompt size < 30,000 chars and deterministic Routine.seen hash gate in care.nothing(p, "tidy")
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}

const ownTmp = mkdtempSync("/tmp/ichor-tighten-test-")
process.env.HOME = ownTmp
process.env.ICHOR_HOME = `${ownTmp}/ichor`
process.env.T3CODE_HOME = `${ownTmp}/t3`
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => {
  try { rmSync(ownTmp, { recursive: true, force: true }) } catch {}
})

const store = await import("../../src/store.ts")
const tighten = await import("../../src/tighten.ts")
const care = await import("../../src/care.ts")
const suggest = await import("../../src/suggest.ts")
const { tag } = await import("../../src/leaders.ts")
import type { Memory, Project, Routine, Suggest } from "../../src/types.ts"

const { all, get, remove, save } = store
const now = Date.now()

const models: Project["models"] = {
  god: "a/b:low",
  leader: "a/b:low",
  party: "a/b:low",
  judge: "a/b:low",
  helper: "a/b:low",
}

// 1. Normalization, Portuguese diacritics & other marks, word count, word boundaries.
{
  eq(tighten.normSentence("  Always   run bun run check... "), "always run bun run check", "normSentence spaces & ellipsis")
  eq(tighten.normSentence("Não faça deploy na sexta-feira!"), "não faça deploy na sexta-feira", "normSentence Portuguese exclamation")
  eq(tighten.normSentence("«Sempre verifique no celular—sem exceção!»"), "sempre verifique no celular—sem exceção", "normSentence guillemets")
  eq(tighten.normSentence("“Don’t skip tests, ever?”"), "don't skip tests, ever", "normSentence smart quotes & ?")
  eq(tighten.normSentence("¿Nunca apague os dados do cliente?"), "nunca apague os dados do cliente", "normSentence inverted mark")
  eq(tighten.wordCount("Não faça deploy"), 3, "3-word Portuguese phrase")
  eq(tighten.wordCount("Não faça deploy sexta"), 4, "4-word Portuguese phrase")
  eq(tighten.wordCount("Don't push to main."), 4, "contraction counts as 1 word")

  // Word-for-word match ignores case, spaces, and final marks, including across newlines and in Portuguese.
  const ptNeedle = tighten.normSentence("Não faça deploy na sexta-feira.")
  need(tighten.containsSentence("Por favor, NÃO   faça\ndeploy na sexta-feira!!! Obrigado.", ptNeedle), "Portuguese sentence must match ignoring case/spaces/marks")
  need(!tighten.containsSentence("Não faça deploy na sexta-feiras.", ptNeedle), "Must respect right word boundary")
  need(!tighten.containsSentence("Senão faça deploy na sexta-feira.", ptNeedle), "Must respect left word boundary")
  need(!tighten.containsSentence("Always run tests before pushing.", tighten.normSentence("Always run tests before push.")), "push must not match pushing")

  // Strip Markdown prefixes.
  eq(tighten.stripPrefix("  - Always run tests first."), "Always run tests first.", "bullet prefix")
  eq(tighten.stripPrefix("> 1. Sempre teste no celular."), "Sempre teste no celular.", "quote + numbered prefix")
}

// 2. Owner message filtering: only from "you", by owner or without by; never guest, another God, habit, back, wake, or god.
{
  const owners = new Set(["u-owner"])
  const projects = new Set(["p-other"])
  need(tighten.isOwnerMessage({ from: "you" }, owners, projects), "from:you without by is owner")
  need(tighten.isOwnerMessage({ from: "you", by: "u-owner" }, owners, projects), "from:you by owner user is owner")
  need(tighten.isOwnerMessage({ from: "you", by: "owner" }, owners, projects), "from:you by literal owner is owner")
  need(!tighten.isOwnerMessage({ from: "you", by: "u-guest" }, owners, projects), "guest message must not protect")
  need(!tighten.isOwnerMessage({ from: "you", by: "p-other" }, owners, projects), "another God message must not protect")
  need(!tighten.isOwnerMessage({ from: "you", habit: "hab-1" }, owners, projects), "habit message must not protect")
  need(!tighten.isOwnerMessage({ from: "you", back: true }, owners, projects), "back answer must not protect")
  need(!tighten.isOwnerMessage({ from: "you", wake: { quest: "q1", n: 1 } }, owners, projects), "wake note must not protect")
  need(!tighten.isOwnerMessage({ from: "you", todo: { id: "td-1", why: "time" } }, owners, projects), "a to-do that wakes the God is not the owner's word")
  need(!tighten.isOwnerMessage({ from: "god" }, owners, projects), "god message must not protect")
}

// 3. Protected sentences in memory & files (said:true, owner chat >=4 words, <4 words ignored, folder-page owner commits).
{
  const ownerMsgs = [
    "Lembre: nunca apague os dados do usuário sem perguntar!",
    "Short rule.",
    "Always inspect phone-sheet.png before shipping anything.",
  ]
  const notes: Memory[] = [
    { id: "m-said", text: "Dark mode only.", at: 1, said: true },
    { id: "m-pt", text: "Nunca apague os dados do usuário sem perguntar.", at: 2 },
    { id: "m-short", text: "Short rule.", at: 3 },
    { id: "m-multi", text: "Always inspect phone-sheet.png before shipping anything. Keep diffs small.", at: 4 },
    { id: "m-free", text: "Build uses bun without a bundler.", at: 5 },
  ]
  const prot = tighten.protectedInMemory(notes, ownerMsgs)
  need(prot.some(p => p.norm === "dark mode only"), "said:true note must be protected even if <4 words")
  need(prot.some(p => p.norm === "nunca apague os dados do usuário sem perguntar"), "Portuguese chat rule must be protected")
  need(!prot.some(p => p.norm === "short rule"), "<4 word chat phrase without said:true must NOT be protected")
  need(prot.some(p => p.norm === "always inspect phone-sheet.png before shipping anything"), "Protected sentence inside multi-sentence note must be found")
  need(!prot.some(p => p.norm.includes("bundler")), "Unmentioned note must not be protected")

  // Owner-added lines from folder history (commits newest-first).
  const commits = [
    // Newest commit: Ichor's care edited an unrelated line.
    { who: "Ichor's care", prevText: "# Rules\n- Keep it dark.\n- Owner added this line.\n- Old helper note.\n", text: "# Rules\n- Keep it dark.\n- Owner added this line.\n- Helper note.\n" },
    // Owner deleted "Owner later removed this." and added "Owner added this line."
    { who: "the owner", prevText: "# Rules\n- Keep it dark.\n- Owner later removed this.\n- Old helper note.\n", text: "# Rules\n- Keep it dark.\n- Owner added this line.\n- Old helper note.\n" },
    // Earlier owner commit added "Owner later removed this."
    { who: "the owner", prevText: "# Rules\n- Keep it dark.\n- Old helper note.\n", text: "# Rules\n- Keep it dark.\n- Owner later removed this.\n- Old helper note.\n" },
    // Initial commit by Ichor.
    { who: "Ichor", prevText: "", text: "# Rules\n- Keep it dark.\n- Old helper note.\n" },
  ]
  const added = tighten.ownerAddedLines(commits)
  need(added.some(l => l.includes("Owner added this line")), `Expected owner-added line, got ${JSON.stringify(added)}`)
  need(!added.some(l => l.includes("Owner later removed")), "Line later removed by the owner must not stay protected")
  need(!added.some(l => l.includes("Keep it dark")), "Line added by Ichor (not the owner) must not be marked owner-added")

  const fileText = "# Rules\n- Keep it dark.\n- Owner added this line.\n- Nunca apague os dados do usuário sem perguntar?\n- Helper note.\n"
  const fileProt = tighten.protectedInFile(fileText, ownerMsgs, added)
  need(fileProt.some(p => p.norm === "owner added this line"), "Folder-page owner line must be protected in file")
  need(fileProt.some(p => p.norm === "nunca apague os dados do usuário sem perguntar"), "Portuguese chat line must be protected in file")
  need(!fileProt.some(p => p.norm === "helper note"), "Unprotected line must not be protected")
}

// 4. Doubles where one copy survives (memory & file) vs dropping both copies.
{
  const m1: Memory = { id: "m-dup-000001", text: "Always run bun run check before pushing.", at: 1, said: true }
  const m2: Memory = { id: "m-dup-000002", text: "ALWAYS run bun run check before pushing!", at: 2, said: true }
  const m3: Memory = { id: "m-keep-000003", text: "Server beta is in Frankfurt.", at: 3 }
  const m4: Memory = { id: "m-keep-000004", text: "Main branch is main.", at: 4 }
  const owner = { kind: "project" as const, id: "p-1", name: "App", memory: [m1, m2, m3, m4] }
  const ownerProt = new Map([[owner.id, tighten.protectedInMemory(owner.memory, [])]])

  // Dropping one duplicate copy leaves the other copy surviving -> ALLOWED, 0 rule cards!
  const resOne = tighten.planTighten({
    owners: [owner],
    ownerProtected: ownerProt,
    files: [],
    answer: { drop: [{ id: tag(m2.id), why: "duplicate" }] },
  })
  eq(resOne.rules.length, 0, "Dropping one duplicate copy must post 0 rule cards")
  eq(resOne.nextOwners[0]?.memory.length, 3, "Dropping one duplicate copy must succeed")

  // Dropping BOTH copies -> first drop succeeds, second drop is blocked & posts a rule card!
  const resBoth = tighten.planTighten({
    owners: [owner],
    ownerProtected: ownerProt,
    files: [],
    answer: {
      drop: [
        { id: tag(m2.id), why: "duplicate" },
        { id: tag(m1.id), why: "also remove" },
      ],
    },
  })
  eq(resBoth.nextOwners[0]?.memory.length, 3, "Only one copy may be dropped; second copy must survive")
  need(resBoth.nextOwners[0]!.memory.some(m => m.id === m1.id), "Surviving copy m1 must remain")
  eq(resBoth.rules.length, 1, "Dropping the last surviving copy must post 1 rule card")
  need(resBoth.rules[0]!.kind === "rule" && resBoth.rules[0]!.old === m1.text && resBoth.rules[0]!.text === undefined, "Rule card must show old words and removal")

  // File double: removing one copy while the other survives -> ALLOWED; removing both -> blocked + rule card!
  const dupFile = [
    "# Rules",
    "- Never force push to main.",
    "- Never force push to main.",
    "- Keep commits small and readable.",
    "- Always inspect the phone screenshot before delivery.",
  ].join("\n") + "\n"
  const fileProt = tighten.protectedInFile(dupFile, ["Never force push to main!"], [])

  const fResOk = tighten.planTighten({
    owners: [],
    ownerProtected: new Map(),
    files: [{ path: "god/app/INSTRUCTIONS.md", text: dupFile, protected: fileProt }],
    answer: {
      edits: [{
        file: "god/app/INSTRUCTIONS.md",
        old: "- Never force push to main.\n- Never force push to main.",
        new: "- Never force push to main.",
        why: "Remove duplicate line",
      }],
    },
  })
  eq(fResOk.rules.length, 0, "Deduplicating a protected file line while one copy survives must post 0 rule cards")
  eq(fResOk.fileChanges.length, 1, "Deduplicating a protected file line must apply")
  need(tighten.matchesOnce(fResOk.fileChanges[0]!.after, "Never force push to main."), "Exactly one copy must remain")

  const fResBlocked = tighten.planTighten({
    owners: [],
    ownerProtected: new Map(),
    files: [{ path: "god/app/INSTRUCTIONS.md", text: dupFile, protected: fileProt }],
    answer: {
      edits: [{
        file: "god/app/INSTRUCTIONS.md",
        old: "- Never force push to main.\n- Never force push to main.",
        new: "",
        why: "Drop both copies",
      }],
    },
  })
  eq(fResBlocked.fileChanges.length, 0, "Dropping both copies of a protected line must not change file")
  eq(fResBlocked.rules.length, 1, "Dropping both copies must post a rule card")
}

// 5. Edits that do not match once (0 matches, 2+ matches, wrong file) & secrets rejected.
{
  const text = "alpha line here\nbeta line here\nalpha line here\ngamma line here\ndelta line here\n"
  need(!tighten.matchesOnce(text, "missing"), "0 matches must fail matchesOnce")
  need(!tighten.matchesOnce(text, "alpha line here"), "2 matches must fail matchesOnce")
  need(tighten.matchesOnce(text, "beta line here"), "1 match must pass matchesOnce")

  const res = tighten.planTighten({
    owners: [],
    ownerProtected: new Map(),
    files: [{ path: "god/app/INSTRUCTIONS.md", text, protected: [] }],
    answer: {
      edits: [
        { file: "god/app/INSTRUCTIONS.md", old: "missing", new: "x", why: "no match" },
        { file: "god/app/INSTRUCTIONS.md", old: "alpha line here", new: "a", why: "matches twice" },
        { file: "god/other/INSTRUCTIONS.md", old: "beta line here", new: "b", why: "other workspace file" },
        { file: "god/INSTRUCTIONS.md", old: "beta line here", new: "b", why: "shared file not included" },
        { file: "god/app/INSTRUCTIONS.md", old: "beta line here", new: "Use sk-live-1234567890abcdef123456", why: "secret in new" },
        { file: "god/app/INSTRUCTIONS.md", old: "gamma line here", new: "g", why: "because token=ghp_1234567890abcdef1234" },
        { file: "god/app/INSTRUCTIONS.md", old: "delta line here", new: "delta", why: "shorter" },
      ],
    },
  })
  eq(res.fileChanges.length, 1, "Only the single valid exact-once edit should apply")
  need(res.fileChanges[0]!.after.includes("delta\n") && res.fileChanges[0]!.after.includes("beta line here") && res.fileChanges[0]!.after.includes("gamma line here"), "Invalid/ambiguous/secret edits must be ignored")
  need(res.changes.some(c => c.includes("delta line here") && c.includes("→") && c.includes("delta")), `Change must list old and new: ${JSON.stringify(res.changes)}`)
}

// 6. Length guard for files (>50% deleted refused; exactly 50% allowed) & notes guard (>50% refused).
{
  const file100 = "a".repeat(100)
  // Deleting 51 chars (leaves 49 < 50) -> REFUSED!
  const resTooShort = tighten.planTighten({
    owners: [],
    ownerProtected: new Map(),
    files: [{ path: "god/app/INSTRUCTIONS.md", text: file100, protected: [] }],
    answer: { edits: [{ file: "god/app/INSTRUCTIONS.md", old: file100, new: "a".repeat(49), why: "cut too much" }] },
  })
  eq(resTooShort.fileChanges.length, 0, "File losing >50% of length must be kept unchanged")
  need(resTooShort.changes.some(c => c.includes("more than half")), `Expected length-guard explanation, got ${JSON.stringify(resTooShort.changes)}`)

  // Deleting 50 chars (leaves 50 == 50%) -> ALLOWED!
  const resHalf = tighten.planTighten({
    owners: [],
    ownerProtected: new Map(),
    files: [{ path: "god/app/INSTRUCTIONS.md", text: file100, protected: [] }],
    answer: { edits: [{ file: "god/app/INSTRUCTIONS.md", old: file100, new: "a".repeat(50), why: "exact half" }] },
  })
  eq(resHalf.fileChanges.length, 1, "Keeping exactly 50% of file length must be allowed")

  // Notes guard: 3 notes, dropping 2 (> half) -> REFUSED!
  const notes3: Memory[] = [
    { id: "n-000001", text: "Note one", at: 1 },
    { id: "n-000002", text: "Note two", at: 2 },
    { id: "n-000003", text: "Note three", at: 3 },
  ]
  const resNotesGuard = tighten.planTighten({
    owners: [{ kind: "project", id: "p-g", name: "Guard", memory: notes3 }],
    ownerProtected: new Map(),
    files: [],
    answer: { drop: [{ id: tag("n-000001"), why: "old" }, { id: tag("n-000002"), why: "old" }] },
  })
  eq(resNotesGuard.nextOwners.length, 0, "Dropping >50% of notes must keep all notes")
  need(resNotesGuard.changes.some(c => c.includes("more than half")), "Must explain half-notes guard")
}

// 7. Max 3 rule cards a night, never repeating a refused card, and instruction-repeats-memory note.
{
  const protNotes: Memory[] = [
    { id: "r-000001", text: "First protected owner rule here.", at: 1, said: true },
    { id: "r-000002", text: "Second protected owner rule here.", at: 2, said: true },
    { id: "r-000003", text: "Third protected owner rule here.", at: 3, said: true },
    { id: "r-000004", text: "Fourth protected owner rule here.", at: 4, said: true },
    { id: "r-000005", text: "Fifth protected owner rule here.", at: 5, said: true },
  ]
  const refusedPrior: Suggest = {
    key: tighten.ruleKey("memory", "First protected owner rule here!"),
    kind: "rule",
    place: "memory",
    old: "First protected owner rule here!",
    why: "Previously declined",
    state: "no",
  }
  const owner = { kind: "project" as const, id: "p-r", name: "Rules", memory: protNotes }
  const protMap = new Map([[owner.id, tighten.protectedInMemory(protNotes, [])]])
  const inst = "- Fifth protected owner rule here.\n- Another instruction about style.\n"

  const res = tighten.planTighten({
    owners: [owner],
    ownerProtected: protMap,
    files: [{ path: "god/rules/INSTRUCTIONS.md", text: inst, protected: [] }],
    answer: {
      drop: protNotes.map(n => ({ id: tag(n.id), why: "try drop" })),
    },
    priorSuggestions: [refusedPrior],
    folderNote: tighten.FOLDER_OFF_NOTE,
  })
  eq(res.nextOwners.length, 0, "No protected note may be dropped automatically")
  eq(res.rules.length, 3, "At most 3 rule cards per run")
  need(!res.rules.some(r => r.kind === "rule" && r.old.includes("First protected")), "Refused rule card must never come back (even with different final punctuation)")
  need(res.rules.some(r => r.kind === "rule" && r.old.includes("Second protected")), "Second protected rule should be proposed")
  need(res.changes.some(c => c.includes("repeats memory note") && c.includes("Fifth protected")), `Expected memory/instruction repeat note: ${JSON.stringify(res.changes)}`)
  need(res.changes.includes(tighten.FOLDER_OFF_NOTE), "Folder note must be included in changes")
}

// 8. Shared god/INSTRUCTIONS.md ownership (oldest non-archived workspace), prompt < 30,000, hash & care.nothing().
{
  const pOld = save("project", {
    id: "0001-oldest",
    name: "Oldest",
    url: "https://example.invalid/old.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      { id: "mo-000001", text: "Always test on mobile first.", at: 1_000, said: true },
      { id: "mo-000002", text: "Run bun run check before push.", at: 2_000 },
    ],
  })
  const pNew = save("project", {
    id: "0002-newer",
    name: "Newer",
    url: "https://example.invalid/new.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [{ id: "mn-000001", text: "Single note only.", at: 1_000 }],
  })
  need(tighten.ownsSharedInstructions(pOld), "Oldest non-archived workspace must own shared god/INSTRUCTIONS.md")
  need(!tighten.ownsSharedInstructions(pNew), "Newer workspace must NOT own shared god/INSTRUCTIONS.md")

  // Archiving oldest transfers shared ownership to next oldest.
  save("project", { ...pOld, archived: now })
  need(tighten.ownsSharedInstructions(pNew), "When oldest is archived, next oldest must own shared god/INSTRUCTIONS.md")
  save("project", pOld)

  // Prompt stays strictly < 30,000 chars even with huge memory and huge instruction files.
  const hugeOwners = [{
    kind: "project" as const,
    id: pOld.id,
    name: pOld.name,
    memory: Array.from({ length: 120 }, (_, i) => ({ id: `mh-${String(i).padStart(6, "0")}`, text: `Memory note ${i} ${"detail ".repeat(35)}`, at: 1_000 + i })),
  }]
  const hugeFiles = [
    { path: "god/oldest/INSTRUCTIONS.md", text: "Rule line about behavior.\n".repeat(900) },
    { path: "god/INSTRUCTIONS.md", text: "Shared instruction line.\n".repeat(900), shared: true },
  ]
  const bigPrompt = tighten.buildTidyPrompt(hugeOwners, hugeFiles)
  need(bigPrompt.length < 30_000, `Tidy prompt must stay below 30,000 chars, got ${bigPrompt.length}`)
  need(bigPrompt.includes("## Workspace Oldest") && bigPrompt.includes("god/oldest/INSTRUCTIONS.md") && bigPrompt.includes("god/INSTRUCTIONS.md"), "Clipped prompt must keep all sections")

  // Hash & care.nothing(p, "tidy"): returns "Nothing has changed since the last time." when Routine.seen matches.
  eq(care.nothing(pNew, "tidy"), "There is nothing to tidy yet.", "1 note with folder off has nothing to tidy")
  eq(care.nothing(pOld, "tidy"), undefined, "2 notes with no prior done run should be ready to tidy")

  const h1 = tighten.tidyHash(care.ask(pOld, "tidy"))
  const h1Again = tighten.tidyHash(care.ask(pOld, "tidy"))
  eq(h1, h1Again, "tidyHash must be deterministic")

  const doneRoutine: Routine = save("routine", {
    id: "r-seen-1",
    project: pOld.id,
    kind: "tidy",
    state: "done",
    at: now - 10_000,
    ended: now - 9_000,
    changes: [],
    seen: h1,
  })
  eq(care.nothing(pOld, "tidy"), "Nothing has changed since the last time.", "nothing() must skip when hash matches last done Routine.seen")

  // If a note changes, hash changes -> care.nothing() allows running again!
  save("project", {
    ...pOld,
    memory: [...(pOld.memory ?? []), { id: "mo-000003", text: "A brand new note arrived.", at: 3_000 }],
  })
  const h2 = tighten.tidyHash(care.ask(get("project", pOld.id)!, "tidy"))
  need(h2 !== h1, "Adding a note must change tidyHash")
  eq(care.nothing(get("project", pOld.id)!, "tidy"), undefined, "nothing() must return undefined after memory changes")

  // Restore original memory and mark routine undone -> undone does not count as done!
  save("project", pOld)
  save("routine", { ...doneRoutine, state: "undone" })
  eq(care.nothing(pOld, "tidy"), undefined, "Undone routine must not block the next run")
  remove("routine", doneRoutine.id)

  // 9. Memory "rule" card end-to-end via care.apply -> suggest.answer("do") -> care.undo().
  const rRule = save("routine", { id: "r-mem-rule", project: pOld.id, kind: "tidy", state: "running", at: now })
  const out = care.apply(get("project", pOld.id)!, rRule, {
    drop: [{ id: tag("mo-000001"), why: "Already in AGENTS.md" }],
  })
  need((get("project", pOld.id)!.memory ?? []).some(m => m.id === "mo-000001"), "Protected note must still be in memory after tidy")
  const card = get("message", `suggest-${rRule.id}-1`)!
  need(card?.suggest?.kind === "rule" && card.suggest.state === "open" && card.suggest.note === "mo-000001", `Expected open rule card, got ${JSON.stringify(card)}`)
  need(out.changes.some(c => c.includes("Suggested: rule in memory")), `Expected rule card in changes: ${JSON.stringify(out.changes)}`)

  // Carrying out the rule card removes the note and creates an undoable routine!
  const beforeRoutines = new Set(all("routine").map(r => r.id))
  const carried = suggest.answer(card.id, "do")
  eq(carried.suggest?.state, "done", "Rule card must become done")
  need(!(get("project", pOld.id)!.memory ?? []).some(m => m.id === "mo-000001"), "Protected note must be removed after Do it")
  const ruleRoutine = all("routine").find(r => !beforeRoutines.has(r.id) && r.project === pOld.id && r.kind === "tidy" && r.state === "done")
  need(!!ruleRoutine, "Carrying out a memory rule card must create a small done routine for take-back")

  // Taking back that small routine restores the exact note synchronously!
  const undone = care.undo(ruleRoutine.id)
  eq(undone.state, "undone", "Rule routine undo must succeed synchronously")
  need((get("project", pOld.id)!.memory ?? []).some(m => m.id === "mo-000001" && m.text === "Always test on mobile first."), "Undo must restore the exact removed rule note")

  // Refusing to carry out a rule card when the old words changed since it was posted.
  const staleCard = save("message", {
    id: "m-stale-rule",
    project: pOld.id,
    from: "god",
    asks: false,
    at: now,
    text: "Suggestion",
    suggest: {
      key: tighten.ruleKey("memory", "Outdated wording that is gone"),
      kind: "rule",
      place: "memory",
      old: "Outdated wording that is gone",
      note: "mo-000001",
      why: "Old",
      state: "open",
    },
  })
  let staleErr = ""
  try { suggest.answer(staleCard.id, "do") } catch (e) { staleErr = e instanceof Error ? e.message : String(e) }
  need(/no longer there/i.test(staleErr), `Stale rule card must be refused cleanly, got: ${staleErr}`)
  eq(get("message", staleCard.id)!.suggest?.state, "open", "Refused stale rule card must remain open")
}

console.log("All tighten checks passed.")
