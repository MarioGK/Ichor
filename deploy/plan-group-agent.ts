// Only the provider is scripted. The production page, sockets, orders and stores
// run in startIchor's child with its own temporary home and loopback database.
import { mock } from "bun:test"
import type { PlanDraft, PlanReply } from "../src/plan-draft.ts"

const home = process.env.ICHOR_HOME
if (!home?.startsWith("/tmp/ichor-page-") || process.env.ICHOR_EMPTY !== "1" ||
    !process.env.TS_URL?.startsWith("http://127.0.0.1:")) throw Error("Requires isolated startIchor")

const questions = [
  {
    question: "Which shelf layout should readers see first when they open the reading list on a phone or a desktop?",
    choices: [
      { label: "List", detail: "Show one compact row per book so more titles fit on a phone without sideways scrolling.", recommended: true },
      { label: "Cards", detail: "Show cover art and a longer description that still wraps cleanly on narrow screens and wider desktop windows." },
    ],
  },
  {
    question: "Which book details should each row include for readers comparing editions before they choose their next book?",
    multi: true,
    choices: [
      { label: "Title", detail: "Name every book at the start of its row so it is easy to recognize.", recommended: true },
      { label: "Author", detail: "Show the writer beside the title for readers browsing by author." },
      { label: "Year", detail: "Show the publication year for readers comparing different editions." },
    ],
  },
  {
    question: "What short heading should open the shelf so readers immediately recognize where their books are kept?",
    suggestion: { text: "Reading now", why: "It is short, ordinary language and names the current shelf." },
  },
  {
    question: "Which short note should appear on unfinished books so readers know exactly how to continue reading later?",
    suggestion: { text: "Pick up where you left off.", why: "It explains how to continue an unfinished book." },
  },
]

const followUp = {
  question: "Where should the author appear now that you included it?",
  tradeoff: "Keeping the author near the title helps scanning; grouping it with the year keeps the row quieter.",
  choices: [
    { label: "Under the title", detail: "Keep the author close to the book name so each row scans quickly.", recommended: true },
    { label: "Beside the year", detail: "Group the author with the publication year at the end of the row." },
  ],
}

type Row = { number: number; question: string; selected: string[]; text: string }

function answerRows(text: string): Row[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed) || !parsed.length) return
    if (!parsed.every(row => row && typeof row === "object" &&
        typeof (row as Row).number === "number" && typeof (row as Row).question === "string" &&
        Array.isArray((row as Row).selected) && (row as Row).selected.every(x => typeof x === "string") &&
        typeof (row as Row).text === "string")) return
    return parsed as Row[]
  } catch {
    return
  }
}

function placement(rows: Row[]) {
  const row = rows.find(item => item.number === 1) ?? rows[0]
  return row?.selected?.find(Boolean) ?? row?.text?.trim() ?? "Under the title"
}

mock.module("../src/god/brainstorm.ts", () => ({
  PlanningIssue: class extends Error {},
  checkEvidence: () => { throw Error("Unexpected evidence check") },
  async brainstorm(d: PlanDraft, me?: { owner?: boolean }) {
    const { readPlanReply } = await import("../src/god/brainstorm-turn.ts")
    const owner = me?.owner !== false
    const rows = answerRows(d.turns.at(-1)?.text ?? "")

    if (d.turns.length === 1) {
      const raw: PlanReply = {
        phase: "ideas",
        text: "Four independent choices shape the shelf. Each has its own answer so nothing is bundled or guessed.",
        questions,
      }
      const reply = readPlanReply(d, JSON.stringify(raw), owner)
      if (!reply) throw Error("Rejected grouped planning questions")
      return reply
    }

    if (rows && rows.length >= 4) {
      if (!rows.some(row => row.question === questions[1]!.question && row.selected.includes("Author"))) {
        throw Error("The grouped answer did not preserve Author selection for the dependent question")
      }
      const raw: PlanReply = {
        phase: "research",
        text: "Because you included the author as a book detail, the next choice depends on where that name should sit in each row.",
        questions: [followUp],
      }
      const reply = readPlanReply(d, JSON.stringify(raw), owner)
      if (!reply) throw Error("Rejected dependent follow-up")
      return reply
    }

    if (rows && rows.length === 1) {
      const where = placement(rows)
      const raw: PlanReply = {
        phase: "review",
        text: `The reading shelf is ready with the author placed ${where}.`,
        proof: "Open the shelf on a phone, verify the four grouped decisions and the follow-up answer, and check that only one copy of each decision was accepted.",
        briefs: d.projects.map((projectId, index) => ({
          project: projectId,
          title: index === 0 ? "Build the reading shelf" : "Check the reading shelf in the second workspace",
          goal: index === 0
            ? `Show the shelf with List or Cards, chosen book details, the heading, the unfinished note and the author placed ${where}.`
            : `Verify the reading shelf and its shared contract with the author placed ${where}.`,
          proof: index === 0
            ? "Reload, answer the grouped choices once and compare every row with its question."
            : "Open the second workspace and confirm its shelf check uses the same headless contract.",
          after: index === 0 ? [] : [0],
        })),
      }
      // The fixture provider jumps from the follow-up turn to review in one reply.
      // Validate the review contract against a proof-phase predecessor.
      const ready: PlanDraft = {
        ...d,
        turns: d.turns.map((turn, index) => index === d.turns.length - 2 && turn.reply
          ? { ...turn, reply: { ...turn.reply, phase: "proof" as const } }
          : turn),
      }
      const reply = readPlanReply(ready, JSON.stringify(raw), owner)
      if (!reply) throw Error("Rejected review")
      return reply
    }

    // Legacy single-question answers are plain text, not grouped rows.
    const raw: PlanReply = {
      phase: "research",
      text: "The earlier shelf choice is kept.",
      questions: [{
        question: "Which reading goal matters most now?",
        choices: [
          { label: "Finish more books", detail: "Keep reading momentum." },
          { label: "Remember details", detail: "Keep useful notes." },
        ],
      }],
    }
    const reply = readPlanReply(d, JSON.stringify(raw), owner)
    if (!reply) throw Error("Rejected legacy follow-up")
    return reply
  },
}))

await import("../src/main.ts")
