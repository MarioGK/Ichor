/**
 * Offline verification of the current 240-character ABILITIES.todo line, 66-note suite
 * inventory in deploy/notes.ts, and documented measurement coverage / missing entries in
 * docs/god-prompt.md. Runs without model access or local ~/.cache files.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function parseTableRow(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return undefined
  return trimmed.slice(1, -1).split("|").map(cell => cell.trim())
}

const SCORE_RE = /^\d+\/\d+\b/
const UNMEASURED_RE = /^(?:not run|Not proven|missing)\b/

function parseFormPair(cell: string, label: string): { first: string; later: string; hasScore: boolean } {
  const parts = cell.split(" / ")
  need(parts.length === 2, `${label} must report First / Later separated by " / ", got: "${cell}"`)
  const [first, later] = [parts[0]!.trim(), parts[1]!.trim()]
  need(SCORE_RE.test(first) || UNMEASURED_RE.test(first), `${label} first form must be a denominator or explicit unmeasured marker, got: "${first}"`)
  need(SCORE_RE.test(later) || UNMEASURED_RE.test(later), `${label} later form must be a denominator or explicit unmeasured marker, got: "${later}"`)
  return { first, later, hasScore: SCORE_RE.test(first) || SCORE_RE.test(later) }
}

const tmp = mkdtempSync("/tmp/ichor-todo-evidence-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const notesMod = await import("../notes.ts")

  // 1. Exact 240-character single-line ABILITIES.todo and current ability budget.
  const todoLine = prompts.ABILITIES.todo
  need(!todoLine.includes("\n") && !todoLine.includes("\r"), "ABILITIES.todo must be a single line.")
  need(prompts.TODO_ABILITY_LIMIT === 240, `Expected TODO_ABILITY_LIMIT === 240, got ${prompts.TODO_ABILITY_LIMIT}`)
  need(todoLine.length === 240, `Expected ABILITIES.todo.length === 240, got ${todoLine.length}: ${todoLine}`)
  const allAbilitiesLen = prompts.abilitiesText(prompts.ABILITIES_ORDER).length
  need(allAbilitiesLen <= prompts.ABILITIES_LIMIT && prompts.ABILITIES_LIMIT === 1100,
    `Expected all abilities (${allAbilitiesLen}) <= ABILITIES_LIMIT (${prompts.ABILITIES_LIMIT}).`)

  // 2. Current 66-note inventory in deploy/notes.ts (without running its model harness); #1-#50 match the documented 50-note matrix.
  const notes = notesMod.NOTES
  const DOCUMENTED_NOTES = 50
  const UNDOCUMENTED_EXTRA_IDS = [
    "ans-same-lang", "ans-pt-to-en", "ans-choice-reworded", "ans-two-clear", "ans-two-unclear",
    "decide-go-en", "decide-change-pt", "decide-push-es", "decide-again-de", "decide-anyway-fr",
    "decide-stop-pt", "wish-while-q-open", "remark-sounds-yes",
    "guest-decide-refused", "god-decide-refused", "routine-decide-refused",
  ]
  const expectedTotal = DOCUMENTED_NOTES + UNDOCUMENTED_EXTRA_IDS.length
  need(notes.length === expectedTotal, `Expected ${expectedTotal} notes in deploy/notes.ts, got ${notes.length}`)
  const seenIds = new Set<string>()
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!
    need(note.n === i + 1, `Expected note at index ${i} to have n=${i + 1}, got n=${note.n} (${note.id})`)
    need(!seenIds.has(note.id), `Duplicate note id in deploy/notes.ts: ${note.id}`)
    seenIds.add(note.id)
  }
  const n43 = notes[42]!
  need(n43.id === "addition-about" && n43.about === "quest-2", `Expected #43 to be addition-about (about quest-2), got #${n43.n} ${n43.id}`)
  need(notes[46]!.id === "todo-after" && notes[47]!.id === "todo-parts" && notes[48]!.id === "todo-time-pt",
    `Expected #47-#49 to be todo-after, todo-parts, todo-time-pt; got ${notes.slice(46, 49).map(n => n.id).join(", ")}`)
  need(notes[49]!.id === "schedule-off", `Expected #50 to be schedule-off, got ${notes[49]!.id}`)
  const extraIds = notes.slice(DOCUMENTED_NOTES).map(n => n.id)
  need(extraIds.join(",") === UNDOCUMENTED_EXTRA_IDS.join(","),
    `Unexpected notes after #${DOCUMENTED_NOTES} in deploy/notes.ts: ${extraIds.join(", ")}`)

  // 3. Locate Quest 27 section in docs/god-prompt.md (preserving the proof anchor heading).
  const docPath = resolve(import.meta.dir, "..", "..", "docs", "god-prompt.md")
  const doc = readFileSync(docPath, "utf8")
  const total = allAbilitiesLen.toLocaleString("en-US")
  need(doc.includes(`10 abilities = ${total} chars including \`cut\``), `Current HEAD row must report ${total} characters.`)
  need(doc.includes(`The ten current ability lines total **${total} characters**`), `Current ability total must be ${total} characters.`)
  const expectedHeading = "## Quest 27: The God's own to-do list (original notes #41–#43, now #47–#49, plus regression checks)"
  const headIdx = doc.indexOf(expectedHeading)
  need(headIdx >= 0, `Missing expected Quest 27 heading in ${docPath}`)
  const afterHead = doc.slice(headIdx + expectedHeading.length)
  const nextH2 = /\n##\s+/.exec(afterHead)
  const section = nextH2 ? afterHead.slice(0, nextH2.index) : afterHead

  // 4. The current line is unmeasured. All scores below belong to the historical wording.
  const quoteMatch = /```text\r?\n([^\r\n]+)\r?\n```/.exec(section)
  need(quoteMatch, "Quest 27 section must quote the exact final ABILITIES.todo line inside a ```text block.")
  const quotedLine = quoteMatch[1]!
  need(quotedLine === todoLine, `Documented ABILITIES.todo line does not match src/prompts.ts:\n  doc: ${quotedLine}\n  src: ${todoLine}`)
  need(quotedLine.length === 240, `Documented ABILITIES.todo line length must be 240, got ${quotedLine.length}`)

  const historical = section.slice(section.indexOf(quoteMatch[0]) + quoteMatch[0].length)
  need(section.includes("**unmeasured**") && historical.includes("Only asked promises") && !todoLine.includes("Only asked promises"),
    "Keep the old measured wording separate from the unmeasured proactive instruction.")

  // 5. Reconcile 43 (258), 49 (294 at 533f5688), and 50 (300 from 58c42d71) notes, stale text removed, and `as` handling accurate.
  for (const required of [
    "43", "258",
    "49", "294", "533f5688",
    "50", "300", "58c42d71",
    "addition-about", "schedule-off",
    "#47", "#48", "#49",
    "q27-4-check-stop2-todo",
    "05c5e5b4", "0117d502",
    "bun deploy/tests/todo-evidence.ts",
  ]) {
    need(section.includes(required), `Quest 27 section is missing required reconciliation text: ${required}`)
  }
  need(!section.includes("complete the full 258-turn table"), "Stale 258-turn completion instruction must be removed from Quest 27 section.")
  need(!section.includes("src/god.ts:1596-1606,1882"), "Stale line-numbered engine-fault paragraph must be updated.")
  need(section.includes('"as"') && section.includes('"became"') && section.includes('"act"') && section.includes('"become"'),
    "Quest 27 section must explain current `as` handling and explicitly keep other typos (`act`, `become`) unsupported.")
  need(/\b(?:not|none\b[^.\n]*?are)\s+retroactively counted as passes/i.test(section) && /remain unsupported/i.test(section),
    "Quest 27 section must state that historical misses are not retroactively counted as passes and other typos remain unsupported.")

  // 6. Verify source attribution table names every reported final-line source and keeps current HEAD Not proven.
  for (const sourceTag of ["`Q27-Final`", "`Q49-Before`", "`Q49-After-Other`", "`Q49-After-Add-PreSched`", "`Current HEAD`"]) {
    need(section.includes(sourceTag), `Matching sources table missing ${sourceTag}`)
  }

  // 7. Parse and verify the Complete 50-note inventory table against deploy/notes.ts.
  const lines = section.split(/\r?\n/)
  const matrixHeader = "| # | Id | Kind | Q27-Final (First / Later) | Q49-Before 05c5e5b4 (First / Later) | Q49-After 0117d502 (First / Later) | Needless to-dos | Coverage & missing |"
  const headerIdx = lines.findIndex(l => l.trim() === matrixHeader)
  need(headerIdx >= 0, `Complete 50-note evidence matrix header missing:\n${matrixHeader}`)

  const rows: string[][] = []
  for (let i = headerIdx + 2; i < lines.length; i++) {
    const cells = parseTableRow(lines[i]!)
    if (!cells) break
    need(cells.length === 8, `Expected 8 columns in 50-note matrix row ${i + 1}, got ${cells.length}: ${lines[i]}`)
    rows.push(cells)
  }
  const documentedNotes = notes.slice(0, DOCUMENTED_NOTES)
  need(rows.length === documentedNotes.length, `50-note matrix must have ${documentedNotes.length} rows, found ${rows.length}`)

  let coveredCount = 0
  let missingCount = 0
  for (let i = 0; i < documentedNotes.length; i++) {
    const note = documentedNotes[i]!
    const [numCell, idCell, kindCell, q27Cell, q49BeforeCell, q49AfterCell, needlessCell, statusCell] = rows[i]!
    need(numCell === String(note.n), `Row ${i + 1}: expected #${note.n}, got "${numCell}"`)
    const docId = idCell!.replace(/^`|`$/g, "")
    need(docId === note.id, `Row #${note.n}: expected id "${note.id}", got "${docId}"`)
    need(kindCell === note.kind, `Row #${note.n} (${note.id}): expected kind "${note.kind}", got "${kindCell}"`)

    const q27 = parseFormPair(q27Cell!, `#${note.n} ${note.id} Q27-Final`)
    const q49Before = parseFormPair(q49BeforeCell!, `#${note.n} ${note.id} Q49-Before`)
    const q49After = parseFormPair(q49AfterCell!, `#${note.n} ${note.id} Q49-After`)

    need(statusCell!.includes("current HEAD Not proven"), `Row #${note.n} (${note.id}) must keep current HEAD explicitly Not proven.`)

    const hasAnyScore = q27.hasScore || q49Before.hasScore || q49After.hasScore
    if (hasAnyScore) {
      coveredCount++
      need(/(?:Q27-Final|Q49-Before|Q49-After)/.test(statusCell!),
        `Row #${note.n} (${note.id}) reports a score without naming its evidence source in Coverage & missing: "${statusCell}"`)
    } else {
      missingCount++
      need(statusCell!.startsWith("missing"), `Row #${note.n} (${note.id}) has no final-line score and must be marked missing: "${statusCell}"`)
      need(needlessCell === "missing", `Row #${note.n} (${note.id}) has no final-line run so Needless to-dos must be "missing", got "${needlessCell}"`)
    }

    if (note.id === "stop-2") {
      need(q27.hasScore && q49Before.hasScore && q49After.hasScore && statusCell!.includes("kept separate"),
        `#10 stop-2 must keep Q27-Final and Quest 49 results in separate columns: "${rows[i]!.join(" | ")}"`)
    }
    if (note.id === "addition-about" || note.id === "addition-next" || note.id === "addition-clarify") {
      need(q49Before.first === "3/3" && q49Before.later === "3/3", `#${note.n} ${note.id} must report 3/3 / 3/3 in Q49-Before.`)
      need(q49After.first.startsWith("Not proven") && q49After.later.startsWith("Not proven"),
        `#${note.n} ${note.id} must remain Not proven on 0117d502 in Q49-After.`)
    }
    if (note.id === "todo-time-pt") {
      need(q27.first.startsWith("2/3") && q27.later.startsWith("2/2") && q27.later.includes("r1 missing"),
        `#49 todo-time-pt must record Q27-Final 2/3 first and 2/2 later (r1 missing), got: "${q27Cell}"`)
    }
  }

  need(coveredCount === 29 && missingCount === 21,
    `Expected 29 notes with final-line evidence and 21 missing across 50 notes; got ${coveredCount} covered, ${missingCount} missing.`)

  console.log(
    `PASS todo-evidence: ABILITIES.todo=${todoLine.length}/240 (1 line), allAbilities=${allAbilitiesLen}/${prompts.ABILITIES_LIMIT}, `
    + `notes=${notes.length} (${documentedNotes.length} documented / ${extraIds.length} newer question+decision notes outside matrix), `
    + `historical matrix=${coveredCount} covered + ${missingCount} missing (current HEAD Not proven).`,
  )
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
