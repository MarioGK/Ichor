/**
 * End-to-end and SSR checks for agent questions on the page, server order, HTTP API, CLI and counters:
 * 1. Self-re-exec in an isolated temporary home (like deploy/tests/ask.ts).
 * 2. Draws every QuestionCard view (choices, several parts, no choices, answered by owner and God,
 *    closed, secret, unread, approval, guest, offline) plus Message (loaded & unloaded quest),
 *    QuestCardView and QuestPageView; verifies none holds an outside address or "T3 Code" or "thread".
 * 3. Verifies counters (collectGoldItems, buildChatStream, questGlance, openNeeds):
 *    one entry per open question with right words, cleared once answered with a button.
 * 4. Starts a real Ichor subprocess (ICHOR_EMPTY=1) and tests WebSocket `answer` order, HTTP
 *    POST /api/quest/<ref> { what: "answer" }, guest refusal, double-answer refusal, second owner
 *    session live update, and deploy/ichor.ts (quest, watch exit 3, answer single & multi).
 */
import { fakeTs as createFakeTs } from "../fake-ts.ts"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

if (!process.env.ICHOR_QUESTIONS_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-questions-test-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ICHOR_HOME: home,
        T3CODE_HOME: join(home, "t3"),
        ICHOR_TEST: "1",
        ICHOR_QUESTIONS_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode || 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const REPO = resolve(import.meta.dir, "../..")
const home = process.env.ICHOR_HOME!

const { openNeeds } = await import("../../src/needs.ts")
const { QuestCardView } = await import("../../src/web/game/board.tsx")
const { buildChatStream, collectGoldItems, Message } = await import("../../src/web/game/chat.tsx")
const { questGlance } = await import("../../src/web/game/glance.ts")
const { QuestPageView } = await import("../../src/web/game/quest.tsx")
const { freePort } = await import("../side.ts")
const madeUp = await import("../made-up.ts")
import type { Message as MessageDoc, Project, Quest, Question, User } from "../../src/types.ts"
import type { QuestionAnswerAttribution, QuestionCardProps } from "../../src/web/game/question.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

function stripDataSvg(html: string): string {
  return html.replace(/src="data:image\/svg\+xml[^"]*"/g, 'src=""')
}

function assertNoLeak(html: string, label: string) {
  const clean = stripDataSvg(html)
  need(!/https?:\/\/|t3:\/\//i.test(clean), `${label}: contains an outside address:\n${clean}`)
  need(!/t3\s*code/i.test(clean), `${label}: contains "T3 Code":\n${clean}`)
  need(!/\bthread\b/i.test(clean), `${label}: contains "thread":\n${clean}`)
}

const NOW = madeUp.NOW
const fallbackOpenQuest: Quest = {
  id: "q-question-choices",
  n: 67,
  project: madeUp.project.id,
  title: "Add gentle reminders when a reading session ends",
  goal: "Add gentle reminders",
  state: "working",
  round: 1,
  at: NOW - 22 * 60_000,
  questions: [
    {
      id: "q-question-choices-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "th-qc-1",
      server: "north",
      at: NOW - 6 * 60_000,
      parts: [
        {
          text: "How should reading reminders appear when a study session finishes?",
          choices: [
            "Banner at the top of the page",
            "Quiet note in the God's conversation",
          ],
        },
      ],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
const baseQuest = madeUp.byKey.question_choices ?? fallbackOpenQuest
const baseTasks = madeUp.tasks.filter(t => t.quest === baseQuest.id)
const noopAnswer = () => true
const noopTell = () => true

// =========================================================================
// 1. Counters: run first using modules present on base so before-checks
//    exercise real behavior rather than failing to import brand-new files.
// =========================================================================
{
  const qOpen = baseQuest
  const askMsg: MessageDoc = {
    id: `ask-${qOpen.questions![0]!.id}`,
    project: madeUp.project.id,
    from: "god",
    text: "Quest 67 asks...",
    asks: true,
    quest: qOpen.id,
    question: qOpen.questions![0]!.id,
    at: NOW - 5 * 60_000,
  }
  const goldOpen = collectGoldItems({
    messages: [askMsg],
    quests: [qOpen],
    projects: [madeUp.project],
    guest: false,
    meId: "owner",
  })
  eq(goldOpen.length, 1, "collectGoldItems must emit exactly 1 entry for 1 open question (not 2)")
  need(!goldOpen[0]!.detail.includes("Stuck, needs a decision"), `collectGoldItems wrong wording: ${goldOpen[0]!.detail}`)
  need(goldOpen[0]!.detail.includes("The builder of task 1 asks"), `collectGoldItems expected question wording: ${goldOpen[0]!.detail}`)

  const glOpen = questGlance(qOpen, { tasks: baseTasks, project: madeUp.project, now: NOW })
  eq(glOpen.state, "Question", "questGlance state must be Question")
  need(glOpen.you && glOpen.you.moves.length > 0, "questGlance buildYou must populate you for open question")

  const needsOpen = openNeeds({
    quests: [qOpen],
    tasks: baseTasks,
    messages: [askMsg],
    projects: [madeUp.project],
    users: [],
  })
  eq(needsOpen.length, 1, "openNeeds must emit 1 need for quest + ask-... message")
  eq(needsOpen[0]!.url, `/#inbox/${encodeURIComponent(askMsg.question!)}`, "openNeeds must open this question")

  // Answer with a button (no new user chat message written after askMsg): waiting counts must drop to 0!
  const qAnswered: Quest = {
    ...qOpen,
    questions: qOpen.questions!.map(x => ({ ...x, state: "answered" as const, answer: "Top banner", by: "owner" as const, ended: NOW })),
  }
  const goldAnswered = collectGoldItems({
    messages: [askMsg],
    quests: [qAnswered],
    projects: [madeUp.project],
    guest: false,
    meId: "owner",
  })
  eq(goldAnswered.length, 0, "answered ask message must no longer count as waiting in collectGoldItems")

  const streamAnswered = buildChatStream({
    messages: [askMsg],
    quests: [qAnswered],
    projects: [madeUp.project],
    guest: false,
    meId: "owner",
  })
  const msgEntry = streamAnswered.stream.find(e => e.kind === "msg" && e.message.id === askMsg.id)
  need(msgEntry && msgEntry.kind === "msg" && msgEntry.needsAnswer === false,
    "answered ask message must have needsAnswer=false in buildChatStream")

  const needsAnswered = openNeeds({
    quests: [qAnswered],
    tasks: baseTasks,
    messages: [askMsg],
    projects: [madeUp.project],
    users: [],
  })
  eq(needsAnswered.length, 0, "openNeeds must drop to 0 once question is answered")
}

need(madeUp.byKey.question_choices && madeUp.byKey.question_answered, "deploy/made-up.ts must include question_choices and question_answered fixtures")
need(existsSync(join(REPO, "src/ask.ts")), "Missing agent question module src/ask.ts")
need(existsSync(join(REPO, "src/web/game/question.tsx")), "Missing question UI component src/web/game/question.tsx")
const { formatAnswerForAgent, parseAsk, parsePendingRequests } = await import("../../src/ask.ts")
const {
  formatMultiAnswer,
  QuestionCard,
  SECRET_CHOICES,
  SECRET_NOTICE,
  TRY_AGAIN,
} = await import("../../src/web/game/question.tsx")

function mkQ(over: Partial<Question>): Question {
  return {
    id: "q-test-q1",
    n: 1,
    who: "task",
    task: 1,
    thread: "thr-internal-only",
    server: "north",
    at: NOW - 60_000,
    parts: [{ text: "Which layout do you prefer?", choices: ["Compact", "Wide"] }],
    about: "other",
    kind: "asked",
    state: "open",
    ...over,
  }
}

function hasAttributionTime(html: string, ts: number): boolean {
  // React can serialize the HTML datetime attribute as dateTime.
  return html.replaceAll(" dateTime=", " datetime=").includes(`<time class="gask-attribution-time" datetime="${new Date(ts).toISOString()}">`)
}

function drawCard(qItem: QuestionCardProps["question"], over: Partial<QuestionCardProps> = {}): string {
  return renderToStaticMarkup(createElement(QuestionCard, {
    question: qItem,
    quest: baseQuest,
    questHref: `#w/${baseQuest.project}/quest/${baseQuest.id}`,
    owner: true,
    connected: true,
    onAnswer: noopAnswer,
    ...over,
  }))
}

// =========================================================================
// 2. SSR views: all 11 states + Message (loaded/unloaded) + Card + QuestPage
// =========================================================================

// 1a. Choices (single part)
{
  const html = drawCard(mkQ({
    parts: [{ text: "How should alerts appear?", choices: ["Top banner", "Subtle inline note"] }],
  }))
  assertNoLeak(html, "choices")
  need(html.includes(`href="#w/${baseQuest.project}/quest/${baseQuest.id}"`), "choices: missing internal quest link")
  need(hasText(html, "The builder of task 1 asks"), "choices: missing who asks")
  need(hasText(html, "How should alerts appear?"), "choices: missing question text")
  need(hasText(html, "Top banner") && hasText(html, "Subtle inline note"), "choices: missing choice buttons")
  need(hasText(html, "Or answer in your own words") && html.includes("<textarea"), "choices: missing free-text field")
}

// The asking agent can recommend a choice by its label or by option metadata.
{
  const parsed = parseAsk({ ask: [
    { question: "Choose a format", choices: ["Text", "Markdown"], recommended: "Markdown" },
    { question: "Choose fields", choices: ["Date", "Title (Recommended)"], multi: true },
  ] })
  need(parsed, "Could not parse a question with a recommended answer")
  eq(parsed.parts[0]?.recommended, "Markdown", "Retain a part's recommendation")
  eq(parsed.parts[1]?.choices[1], "Title (Recommended)", "Retain the exact selection value")
  const card = drawCard(mkQ({ parts: parsed.parts }))
  eq([...card.matchAll(/class="gask-recommended"/g)].length, 2, "Show one recommendation per part")
  need(!card.includes('aria-pressed="true"'), "Recommended answers must start unselected")

  const recovery = parsePendingRequests([{ question: "Which view?", options: [
    { label: "List", recommended: true }, { label: "Grid" },
  ] }])
  eq(recovery?.parts[0]?.recommended, "List", "Retain the provider's recommendation")
  const single = drawCard(mkQ({ parts: recovery!.parts }))
  need(single.includes('<span class="gask-recommended">Recommended</span>List'), "Show the recommendation on a single-choice card")

  const plain = drawCard(mkQ({ parts: [{ text: "Which view?", choices: ["List", "Grid"] }] }))
  need(!plain.includes('class="gask-recommended"'), "Do not infer a recommendation from the order")

  for (const about of ["money", "delete", "live"] as const) {
    for (const parts of [parsed.parts, recovery!.parts]) {
      const risk = drawCard(mkQ({ about, parts }))
      need(!risk.includes('class="gask-recommended"'), `${about}: marked choices must not receive a recommendation`)
      need(risk.includes('gask-choice') && !risk.includes('(Recommended)'), `${about}: choices must stay available to the owner`)
    }
  }

  const secret = parseAsk({ about: "keys", ask: [
    { question: "Enter the token", choices: ["Read it from Settings"], recommended: "Read it from Settings" },
  ] })
  need(secret?.secret && secret.parts.every(part => part.recommended === undefined), "Credential questions must drop recommendations")
}
// 1b. Several parts (with multi-select + numbered answer formatting)
{
  const multiParts = [
    { text: "Which format comes first?", choices: ["Plain text", "Markdown"] },
    { text: "Which fields should be kept?", choices: ["Title", "Notes", "Dates"], multi: true },
  ]
  const html = drawCard(mkQ({ who: "leader", task: undefined, parts: multiParts }))
  assertNoLeak(html, "several-parts")
  need(hasText(html, "The Leader asks"), "several-parts: missing who asks")
  need(hasText(html, "1.") && hasText(html, "Which format comes first?"), "several-parts: missing part 1")
  need(hasText(html, "2.") && hasText(html, "Which fields should be kept?"), "several-parts: missing part 2")
  need(hasText(html, "Pick one or more"), "several-parts: missing multi-select hint")
  need(hasText(html, ">Send<") || html.includes(">Send<"), "several-parts: missing single Send button")
  need(hasText(html, "Or answer in your own words"), "several-parts: missing free-text option")

  const formatted = formatMultiAnswer(multiParts, { 0: ["Markdown"], 1: ["Title", "Dates"] })
  eq(formatted, "1. Markdown\n2. Title, Dates", "formatMultiAnswer must output numbered lines")
  const forAgent = formatAnswerForAgent(mkQ({ parts: multiParts, state: "answered", answer: formatted }))
  eq(
    forAgent,
    "1. Which format comes first?\nAnswer: Markdown\n\n2. Which fields should be kept?\nAnswer: Title, Dates",
    "formatAnswerForAgent must pair formatMultiAnswer lines with their questions",
  )
}

// 1c. No choices (free text only)
{
  const html = drawCard(mkQ({
    parts: [{ text: "What wording should the empty state use?", choices: [] }],
  }))
  assertNoLeak(html, "no-choices")
  need(hasText(html, "What wording should the empty state use?"), "no-choices: missing question text")
  need(hasText(html, "Answer in your own words") && html.includes("<textarea"), "no-choices: missing text field")
  need(hasText(html, "Send answer"), "no-choices: missing submit button")
}

// 1d. Answered by owner (no verified attribution -> neutral "Answered")
{
  const html = drawCard(mkQ({
    state: "answered",
    answer: "Top banner",
    by: "owner",
    ended: NOW - 10_000,
  }))
  assertNoLeak(html, "answered-owner")
  need(hasText(html, "Answered") && !hasText(html, "Answered by you") && hasText(html, "Top banner"), "answered-owner: missing neutral answer or attribution")
  need(!html.includes("gask-attribution"), "answered-owner: must not render attribution list without verified entries")
  need(!html.includes("<button") && !html.includes("<textarea"), "answered-owner: must have no buttons or field")
}

// 1d-attr. Answered with multiple verified people and successive corrections in accepted order
{
  const t1 = NOW - 3 * 3600_000
  const t2 = NOW - 2 * 3600_000
  const t3 = NOW - 30 * 60_000
  const entries: QuestionAnswerAttribution[] = [
    { name: "Alice Mercer", role: "global", action: "answered", at: t1 },
    { name: "Bob Delgado", role: "project", action: "corrected", at: t2 },
    { name: "Clara Okafor-Lindqvist", role: "global", action: "corrected", at: t3 },
  ]
  const html = drawCard({
    ...mkQ({
      state: "answered",
      answer: "Use the compact banner with a quiet close control",
      by: "owner",
      ended: t3,
    }),
    answerAttribution: entries,
  })
  assertNoLeak(html, "answered-attributed-multi")
  need(hasText(html, "Use the compact banner with a quiet close control"), "answered-attributed-multi: missing current answer")
  need(!hasText(html, "Answered by you"), "answered-attributed-multi: must not use viewer-based label")
  need(html.includes('class="gask-attribution"') && html.includes('aria-label="Answer history"'), "answered-attributed-multi: missing ordered history list")
  const pos1 = html.indexOf("Alice Mercer")
  const pos2 = html.indexOf("Bob Delgado")
  const pos3 = html.indexOf("Clara Okafor-Lindqvist")
  need(pos1 > 0 && pos2 > pos1 && pos3 > pos2, "answered-attributed-multi: entries must stay in accepted order")
  need(hasText(html, "Global owner") && hasText(html, "Project Owner"), "answered-attributed-multi: missing distinct role labels")
  need(hasText(html, "Answered") && hasText(html, "Corrected"), "answered-attributed-multi: missing action labels")
  for (const ts of [t1, t2, t3]) {
    need(hasAttributionTime(html, ts),
      `answered-attributed-multi: missing semantic <time> for ${ts}`)
  }
  need(!html.includes("<button") && !html.includes("<textarea"), "answered-attributed-multi: must have no buttons or field")
}

// 1d-unknown. Empty or blank attribution falls back to neutral "Answered"
{
  const emptyHtml = drawCard({
    ...mkQ({ state: "answered", answer: "Keep dark borders", by: "owner", ended: NOW - 10_000 }),
    answerAttribution: [],
  })
  assertNoLeak(emptyHtml, "answered-empty-attribution")
  need(hasText(emptyHtml, "Answered") && !hasText(emptyHtml, "Answered by you") && !emptyHtml.includes("gask-attribution"),
    "answered-empty-attribution: must fall back to neutral Answered")

  const blankHtml = drawCard({
    ...mkQ({ state: "answered", answer: "Keep dark borders", by: "owner", ended: NOW - 10_000 }),
    answerAttribution: [{ name: "   ", role: "global", action: "answered", at: NOW - 10_000 }],
  })
  assertNoLeak(blankHtml, "answered-blank-attribution")
  need(hasText(blankHtml, "Answered") && !hasText(blankHtml, "Answered by you") && !blankHtml.includes("gask-attribution"),
    "answered-blank-attribution: blank name must fall back to neutral Answered")
}

// 1e. Answered by God (with reason, ignoring any human attribution list)
{
  const html = drawCard({
    ...mkQ({
      state: "answered",
      answer: "Newest first",
      by: "god",
      why: "Your workspace notes say lists always open newest first.",
      ended: NOW - 10_000,
    }),
    answerAttribution: [{ name: "Should Not Show", role: "global", action: "answered", at: NOW - 10_000 }],
  })
  assertNoLeak(html, "answered-god")
  need(hasText(html, "Answered by the God") && hasText(html, "Newest first"), "answered-god: missing God attribution or answer")
  need(hasText(html, "Your workspace notes say lists always open newest first."), "answered-god: missing God reason")
  need(!hasText(html, "Should Not Show") && !html.includes("gask-attribution"), "answered-god: must preserve God attribution")
  need(!html.includes("<button") && !html.includes("<textarea"), "answered-god: must have no buttons or field")
}

// 1f. Closed
{
  const html = drawCard({
    ...mkQ({
      state: "closed",
      why: "The quest was stopped.",
      ended: NOW - 5_000,
    }),
    answerAttribution: [{ name: "Closed Unused", role: "project", action: "answered", at: NOW - 5_000 }],
  })
  assertNoLeak(html, "closed")
  need(hasText(html, "Closed: The quest was stopped."), "closed: missing closed reason line")
  need(!hasText(html, "Closed Unused") && !html.includes("gask-attribution"), "closed: must not render attribution list")
  need(!html.includes("<button") && !html.includes("<textarea"), "closed: must have no buttons or field")
}

// 1g. Secret
{
  const html = drawCard(mkQ({
    about: "keys",
    secret: true,
    parts: [{ text: "What is the calendar webhook key?", choices: [...SECRET_CHOICES] }],
  }))
  assertNoLeak(html, "secret")
  need(!html.includes("<textarea") && !html.includes("<input"), "secret: must render no text field")
  need(hasText(html, SECRET_NOTICE), "secret: missing settings hint")
  need(html.includes(`href="#w/${baseQuest.project}/setup"`), "secret: missing internal settings link")
  need(hasText(html, SECRET_CHOICES[0]) && hasText(html, SECRET_CHOICES[1]), "secret: missing fixed choices")
  eq([...html.matchAll(/<button\b/g)].length, 2, "secret: must have exactly its two fixed choice buttons")
}

// Stored questions can predate both the detector and the fixed choices.
const credentials = [
  "Please type your Stripe key here",
  "Please supply your Stripe key",
  "Your Stripe key?",
  "Please paste your GitHub PAT",
  "What is your account passcode?",
  "Please enter your banking PIN",
  "Please enter your wallet seed phrase",
  "What is your 12-word recovery phrase?",
  "Please enter the code from an authenticator app",
  "Paste the wallet seed phrase",
  "Enter the OTP",
  "Enter the code sent to your phone",
  "¿Cuál es la contraseña de la cuenta?",
  "Qual é a senha da conta?",
  "Quel est le mot de passe du compte ?",
  "Wie lautet das Passwort für das Konto?",
  "Qual è la parola d'ordine dell'account?",
  "Wat is het wachtwoord van het account?",
  "Какой пароль от аккаунта?",
  "アカウントのパスワードは何ですか？",
  "账户的密码是什么？",
  "계정 비밀번호가 무엇인가요?",
  "Jakie jest hasło do konta?",
  "Hesap şifresi nedir?",
  "ما هي كلمة المرور للحساب؟",
  "¿Cuál es la clave secreta del webhook?",
  "Quelle est la clé API ?",
  "Wie lautet der API-Schlüssel?",
]
const protectedQuestions = [
  ...credentials.flatMap(text => [
    mkQ({ parts: [{ text, choices: ["Agent option"] }] }),
    mkQ({ parts: [{ text: "Choose", choices: [text, "Agent option"] }] }),
  ]),
  mkQ({ secret: true, parts: [{ text: "Choose", choices: ["Agent option"] }] }),
  mkQ({ about: "keys", parts: [{ text: "Choose", choices: ["Agent option"] }] }),
].map((x, i) => ({ ...x, id: "protected-" + i, n: i + 1, thread: "agent-" + i }))
for (const question of protectedQuestions) {
  const html = drawCard(question, { compact: true })
  need(hasText(html, SECRET_NOTICE) && SECRET_CHOICES.every(c => hasText(html, c)), "Missing Settings controls")
  need(!/<(?:input|textarea)\b|Agent option/.test(html), "Credential card exposed arbitrary input")
  eq([...html.matchAll(/<button\b/g)].length, 2, "Only the two Settings choices")
}
for (const questHref of ["//outside.invalid", "/\\outside.invalid", "/\t/outside.invalid"]) {
  need(!drawCard(mkQ({}), { questHref }).includes("outside.invalid"), "Quest link left Ichor")
}
const warning = "Never type keys or passwords here. Put them in Settings."
const ordinary = drawCard(mkQ({ parts: [{ text: "Please type your primary key here", choices: [] }] }))
need(ordinary.includes("<textarea") && ordinary.includes(">" + warning + "<"), "Primary key needs ordinary controls and warning")
const pinSidebar = drawCard(mkQ({ parts: [{ text: "Should I pin the sidebar?", choices: ["Yes", "No"] }] }))
need(pinSidebar.includes("<textarea") && hasText(pinSidebar, "Yes") && hasText(pinSidebar, "No") && !hasText(pinSidebar, SECRET_NOTICE),
  "Pinning an item needs ordinary choices and text field, not Settings controls")
const resetExpiryCard = drawCard(mkQ({
  parts: [{ text: "Should the password reset link expire after 15 minutes or one hour?", choices: ["15 minutes", "One hour"] }],
}))
need(resetExpiryCard.includes("<textarea") && hasText(resetExpiryCard, "15 minutes") && hasText(resetExpiryCard, "One hour") && !hasText(resetExpiryCard, SECRET_NOTICE),
  "Password reset expiry policy needs its supplied choices and text field, not Settings controls")
const requireApiKeyCard = drawCard(mkQ({
  parts: [{ text: "Should we require an API key for this endpoint?", choices: ["Yes", "No"] }],
}))
need(requireApiKeyCard.includes("<textarea") && hasText(requireApiKeyCard, "Yes") && hasText(requireApiKeyCard, "No") && !hasText(requireApiKeyCard, SECRET_NOTICE),
  "API key requirement policy needs its supplied choices and text field, not Settings controls")
const mixed = drawCard(mkQ({ parts: [
  { text: "Which format?", choices: ["CSV", "JSON"] },
  { text: "Which title?", choices: [] },
] }))
need(mixed.includes("<input") && mixed.includes("<textarea"), "Multipart free text missing")
eq(mixed.split(warning).length - 1, 2, "Each multipart field needs its own warning")
const css = readFileSync(join(REPO, "src/web/game/question.css"), "utf8")
const tokensCss = readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8")
const tapPx = Number(tokensCss.match(/--tap:\s*(\d+(?:\.\d+)?)px/)?.[1] ?? 0)
const gaskQuestRule = css.match(/\.gask-quest\s*\{([^}]*)\}/)?.[1] ?? ""
const gaskQuestMinH = gaskQuestRule.match(/min-height:\s*([^;]+)/)?.[1]?.trim() ?? ""
const gaskQuestPx = gaskQuestMinH === "var(--tap)" ? tapPx : Number(gaskQuestMinH.match(/^(\d+(?:\.\d+)?)px$/)?.[1] ?? 0)
need(gaskQuestPx >= 44, `The full quest anchor must be at least 44px high (got ${gaskQuestMinH || "unset"}, --tap=${tapPx}px)`)

// 1h. Unread
{
  const html = drawCard(mkQ({
    who: "judge",
    task: undefined,
    kind: "unread",
    about: "unknown",
    parts: [{ text: "The Angel waits for an answer that Ichor cannot read. You can try again.", choices: [TRY_AGAIN] }],
  }))
  assertNoLeak(html, "unread")
  need(hasText(html, "The Angel waits for an answer that Ichor cannot read"), "unread: missing plain text")
  need(!html.includes("<textarea"), "unread: must have no text field")
  need(hasText(html, TRY_AGAIN), "unread: missing Try again button")
  eq([...html.matchAll(/<button\b/g)].length, 1, "unread: must have exactly one button")
}

// 1i. Approval
{
  const html = drawCard(mkQ({
    who: "check",
    task: 2,
    kind: "approval",
    about: "unknown",
    parts: [{ text: "The helper that checks task 2 waits for a permission that Ichor cannot give. You can try again.", choices: [TRY_AGAIN] }],
  }))
  assertNoLeak(html, "approval")
  need(hasText(html, "waits for a permission that Ichor cannot give"), "approval: missing plain text")
  need(!html.includes("<textarea"), "approval: must have no text field")
  need(hasText(html, TRY_AGAIN), "approval: missing Try again button")
  eq([...html.matchAll(/<button\b/g)].length, 1, "approval: must have exactly one button")
}

// 1j. Guest (open and answered)
{
  const guestOpen = drawCard(mkQ({}), { owner: false, questHref: undefined })
  assertNoLeak(guestOpen, "guest-open")
  need(hasText(guestOpen, "Which layout do you prefer?"), "guest-open: guest must read the question")
  need(hasText(guestOpen, "The owner answers this question."), "guest-open: guest must see that the owner answers")
  need(!guestOpen.includes("<button") && !guestOpen.includes("<textarea"), "guest-open: guest must see no buttons or field")
  need(!guestOpen.includes(`#w/${baseQuest.project}/quest/`), "guest-open: guest must see no workspace quest link")

  const guestAnswered = drawCard(
    mkQ({ state: "answered", answer: "Compact", by: "god", why: "Internal owner memory secret" }),
    { owner: false, questHref: undefined },
  )
  assertNoLeak(guestAnswered, "guest-answered")
  need(hasText(guestAnswered, "Compact") && hasText(guestAnswered, "Answered by the God"), "guest-answered: guest must read answer")
  need(!guestAnswered.includes("Internal owner memory secret"), "guest-answered: guest must not see internal God reason")
  need(!guestAnswered.includes("<button"), "guest-answered: no buttons")
}

// 1k. Offline
{
  const html = drawCard(mkQ({}), { connected: false })
  assertNoLeak(html, "offline")
  need(html.includes('role="status"') && html.includes("Offline"), "offline: must explain why disabled with role=status")
  need(html.includes("disabled"), "offline: controls must be disabled")
}

// 1l. Message in chat.tsx (loaded quest vs unloaded quest), QuestCardView, QuestPageView
{
  const qOpen = madeUp.byKey.question_choices!
  const qAns = madeUp.byKey.question_answered!
  const openMsg: MessageDoc = {
    id: `ask-${qOpen.questions![0]!.id}`,
    project: madeUp.project.id,
    from: "god",
    text: "Fallback message text when quest is not loaded.",
    asks: true,
    quest: qOpen.id,
    question: qOpen.questions![0]!.id,
    at: NOW - 6 * 60_000,
  }

  const msgLoaded = renderToStaticMarkup(createElement(Message, {
    m: openMsg,
    users: [],
    projects: [madeUp.project],
    quests: [qOpen],
    media: [],
    messages: [openMsg],
    needsAnswer: true,
  }))
  assertNoLeak(msgLoaded, "message-loaded")
  need(msgLoaded.includes(`data-question="${qOpen.questions![0]!.id}"`), "message-loaded: must render QuestionCard")
  need(hasText(msgLoaded, "Banner at the top of the page"), "message-loaded: must show choice buttons")

  const msgUnloaded = renderToStaticMarkup(createElement(Message, {
    m: openMsg,
    users: [],
    projects: [madeUp.project],
    quests: [],
    media: [],
    messages: [openMsg],
    needsAnswer: true,
  }))
  assertNoLeak(msgUnloaded, "message-unloaded")
  need(hasText(msgUnloaded, "Fallback message text when quest is not loaded."), "message-unloaded: must fall back to plain message text")

  const cardOpen = renderToStaticMarkup(createElement(QuestCardView, {
    q: qOpen,
    tasks: baseTasks,
    project: madeUp.project,
    owner: true,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
  assertNoLeak(cardOpen, "card-open")
  need(cardOpen.includes(`data-question="${qOpen.questions![0]!.id}"`) && hasText(cardOpen, "Banner at the top of the page"),
    "card-open: QuestCardView must render open QuestionCard")

  const cardAnswered = renderToStaticMarkup(createElement(QuestCardView, {
    q: qAns,
    tasks: madeUp.tasks.filter(t => t.quest === qAns.id),
    project: madeUp.project,
    owner: true,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
  assertNoLeak(cardAnswered, "card-answered")
  need(cardAnswered.includes(`data-question="${qAns.questions![0]!.id}"`) && hasText(cardAnswered, "Answered") && !hasText(cardAnswered, "Answered by you"),
    "card-answered: QuestCardView must show answered question")
  need(!cardAnswered.includes("gask-choice"), "card-answered: choice buttons must be gone after answering")

  const completedAttr1 = NOW - 4 * 3600_000
  const completedAttr2 = NOW - 2 * 3600_000
  const completedQuestion = {
    ...qAns.questions![0]!,
    state: "answered" as const,
    by: "owner" as const,
    answer: "Keep the archive banner compact",
    ended: completedAttr2,
    answerAttribution: [
      { name: "Alice Mercer", role: "global", action: "answered", at: completedAttr1 },
      { name: "Nadia Benali", role: "project", action: "corrected", at: completedAttr2 },
    ] satisfies QuestionAnswerAttribution[],
  } as Question
  const qCompleted: Quest = {
    ...qAns,
    id: "q-completed-attr",
    state: "delivered",
    ended: NOW - 60_000,
    questions: [completedQuestion],
  }
  const pageCompleted = renderToStaticMarkup(createElement(QuestPageView, {
    q: qCompleted,
    tasks: [],
    quests: [...madeUp.quests, qCompleted],
    allTasks: madeUp.tasks,
    project: { ...madeUp.project, live: undefined }, // Keep the intentional “Try it” URL out of the full-page leak check.
    leaders: madeUp.leaders,
    users: [],
    media: [],
    backTo: `w/${madeUp.project.id}/board`,
    backLabel: "Back to board",
    backShort: "Board",
    target: "details",
    now: NOW,
    tell: noopTell,
  }))
  assertNoLeak(pageCompleted, "questpage-completed-attribution")
  need(pageCompleted.includes(`data-question="${completedQuestion.id}"`), "questpage-completed-attribution: must render past QuestionCard")
  need(hasText(pageCompleted, "Alice Mercer") && hasText(pageCompleted, "Nadia Benali"), "questpage-completed-attribution: missing owner names")
  need(pageCompleted.indexOf("Alice Mercer") < pageCompleted.indexOf("Nadia Benali"), "questpage-completed-attribution: entries must keep accepted order")
  need(hasText(pageCompleted, "Global owner") && hasText(pageCompleted, "Project Owner"), "questpage-completed-attribution: missing roles")
  need(hasText(pageCompleted, "Answered") && hasText(pageCompleted, "Corrected"), "questpage-completed-attribution: missing actions")
  need(hasAttributionTime(pageCompleted, completedAttr1) && hasAttributionTime(pageCompleted, completedAttr2),
    "questpage-completed-attribution: missing semantic timestamps")

  const pageOpen = renderToStaticMarkup(createElement(QuestPageView, {
    q: qOpen,
    tasks: baseTasks,
    quests: madeUp.quests,
    allTasks: madeUp.tasks,
    project: madeUp.project,
    leaders: madeUp.leaders,
    users: [],
    media: [],
    backTo: `w/${madeUp.project.id}/board`,
    backLabel: "Back to board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
  }))
  assertNoLeak(pageOpen, "questpage-open")
  need(pageOpen.includes(`data-question="${qOpen.questions![0]!.id}"`), "questpage-open: must show QuestionCard at top")
  need(!pageOpen.includes("gk-you"), "questpage-open: must not duplicate generic You plate beside QuestionCard")
}

// =========================================================================
// 3. Real Ichor server: WS order `answer`, HTTP POST /api/quest/<ref>, guest refusal,
//    double-answer refusal, second owner session broadcast, and deploy/ichor.ts CLI
// =========================================================================

const ts = createFakeTs()
const putDoc = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }

const now = Date.now()
const models = {
  god: "atelier/quill:high",
  leader: "atelier/quill:high",
  party: "atelier/spark:medium",
  judge: "atelier/quill:high",
  helper: "atelier/reed:low",
}
const pDoc: Project = {
  id: "p-qtest",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  expected: ["guest@example.com"],
  models,
}
const qWs: Quest = {
  id: "q-ws",
  n: 1,
  project: pDoc.id,
  title: "WS question quest",
  goal: "Answer via socket",
  state: "working",
  round: 1,
  at: now - 60_000,
  questions: [
    {
      id: "q-ws-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "thr-ws-1",
      server: "alpha",
      at: now - 30_000,
      parts: [{ text: "Which banner style?", choices: ["Banner at the top", "Inline note"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
const qApi: Quest = {
  id: "q-api",
  n: 2,
  project: pDoc.id,
  title: "API question quest",
  goal: "Answer via API",
  state: "working",
  round: 1,
  at: now - 50_000,
  questions: [
    {
      id: "q-api-q1",
      n: 1,
      who: "leader",
      thread: "thr-api-1",
      server: "alpha",
      at: now - 25_000,
      parts: [{ text: "Keep dark borders?", choices: ["Keep it dark", "Soften them"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
const qCliOne: Quest = {
  id: "q-cli-one",
  n: 3,
  project: pDoc.id,
  title: "CLI single question",
  goal: "Answer via CLI",
  state: "working",
  round: 1,
  at: now - 40_000,
  questions: [
    {
      id: "q-cli-one-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "thr-cli-1",
      server: "alpha",
      at: now - 20_000,
      parts: [{ text: "Compact or wide cards?", choices: ["Compact", "Wide"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
const qCliTwo: Quest = {
  id: "q-cli-two",
  n: 4,
  project: pDoc.id,
  title: "CLI two open questions",
  goal: "Choose question number",
  state: "working",
  round: 1,
  at: now - 35_000,
  questions: [
    {
      id: "q-cli-two-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "thr-cli-2a",
      server: "alpha",
      at: now - 15_000,
      parts: [{ text: "Include timestamps?", choices: ["Yes", "No"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
    {
      id: "q-cli-two-q2",
      n: 2,
      who: "task",
      task: 2,
      thread: "thr-cli-2b",
      server: "alpha",
      at: now - 10_000,
      parts: [{ text: "Which export format?", choices: ["Plain text", "Markdown"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}

putDoc.run("user", "owner", JSON.stringify({ id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 86_400_000 } satisfies User))
putDoc.run("project", pDoc.id, JSON.stringify(pDoc))
const protectedQuest = { ...qApi, id: "protected", n: 5, questions: protectedQuestions }
const primaryQuest: Quest = {
  ...qApi, id: "q-primary", n: 7,
  questions: [mkQ({ id: "primary-q1", parts: [{ text: "Please type your primary key here", choices: [] }] })],
}
const pinQuest: Quest = {
  ...qApi,
  id: "q-pin",
  n: 6,
  title: "Sidebar pin question",
  questions: [
    {
      id: "q-pin-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "thr-pin-1",
      server: "alpha",
      at: now - 12_000,
      parts: [{ text: "Should I pin the sidebar?", choices: ["Yes", "No"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
const policyQuest: Quest = {
  ...qApi,
  id: "q-policy",
  n: 8,
  title: "Auth policy decisions",
  questions: [
    {
      id: "policy-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "thr-policy-1",
      server: "alpha",
      at: now - 11_000,
      parts: [{ text: "Should the password reset link expire after 15 minutes or one hour?", choices: ["15 minutes", "One hour"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
    {
      id: "policy-q2",
      n: 2,
      who: "task",
      task: 2,
      thread: "thr-policy-2",
      server: "alpha",
      at: now - 10_500,
      parts: [{ text: "Should we require an API key for this endpoint?", choices: ["Yes", "No"] }],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}
putDoc.run("message", "ask-policy-q1", JSON.stringify({
  id: "ask-policy-q1",
  project: pDoc.id,
  from: "god",
  text: "Should the password reset link expire after 15 minutes or one hour?",
  quest: policyQuest.id,
  question: "policy-q1",
  asks: true,
  at: now - 11_000,
}))
for (const question of protectedQuestions) {
  const id = "ask-" + question.id
  putDoc.run("message", id, JSON.stringify({
    id, project: pDoc.id, from: "god", text: "Use Settings", quest: protectedQuest.id, question: question.id, asks: true, at: now,
  }))
}
for (const q of [qWs, qApi, qCliOne, qCliTwo, protectedQuest, pinQuest, primaryQuest, policyQuest]) putDoc.run("quest", q.id, JSON.stringify(q))

let oauthAsked = new URLSearchParams()
const fakeTs = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    const u = new URL(r.url)
    const path = u.pathname
    if (path === "/oauth/userinfo") {
      return Response.json({ sub: "u-guest-q", email: "guest@example.com", email_verified: true, name: "Guest" })
    }
    if (path !== "/oauth/token") {
      return fetch(`${ts.url}${path}${u.search}`, { method: r.method, headers: r.headers, body: r.method === "GET" || r.method === "HEAD" ? undefined : await r.arrayBuffer() })
    }
    const form = new URLSearchParams(await r.text())
    if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== oauthAsked.get("code_challenge")) {
      return new Response(null, { status: 400 })
    }
    const claims = { iss: `http://127.0.0.1:${fakeTs.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "u-guest-q", nonce: oauthAsked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})

const port = freePort()
const baseUrl = `http://127.0.0.1:${port}`
const startApp = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: REPO,
  stdout: "ignore",
  stderr: "inherit",
  env: {
    PATH: process.env.PATH!,
    HOME: home,
    ICHOR_HOME: home,
    ICHOR_PORT: String(port),
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: baseUrl,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    TS_URL: `http://127.0.0.1:${fakeTs.port}`,
    TS_KEY: ts.apiKey,
    TS_DATABASE: ts.database,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  },
})

let app = startApp()

function openWs(cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: baseUrl } } as never)
  const seen: any[] = []
  const waiters: { check: (m: any) => unknown; ok: (v: any) => void }[] = []
  ws.onmessage = e => {
    const msg = JSON.parse(String(e.data))
    seen.push(msg)
    for (let i = waiters.length - 1; i >= 0; i--) {
      const hit = waiters[i]!.check(msg)
      if (hit) {
        const w = waiters.splice(i, 1)[0]!
        w.ok(hit)
      }
    }
  }
  const until = <T = any>(what: string, check: (m: any) => T | undefined | false, ms = 10_000): Promise<T> => {
    for (const m of seen) {
      const hit = check(m)
      if (hit) return Promise.resolve(hit)
    }
    return new Promise((ok, fail) => {
      const w = { check, ok }
      waiters.push(w)
      setTimeout(() => {
        const idx = waiters.indexOf(w)
        if (idx >= 0) { waiters.splice(idx, 1); fail(new Error(what)) }
      }, ms)
    })
  }
  const send = (order: string, payload: Record<string, unknown>) => ws.send(JSON.stringify({ order, ...payload }))
  return { ws, seen, until, send }
}

const stay = (path: string, init: RequestInit = {}) => fetch(baseUrl + path, { redirect: "manual", ...init })
const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""

let wsOwner1: ReturnType<typeof openWs> | undefined
let wsOwner2: ReturnType<typeof openWs> | undefined
let wsGuest: ReturnType<typeof openWs> | undefined

async function waitForApp() {
  for (const end = Date.now() + 25_000; ; ) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) break
    need(Date.now() < end && app.exitCode === null, `Ichor did not start (exit=${app.exitCode})`)
    await Bun.sleep(40)
  }
}

try {
  await waitForApp()
  const key = readFileSync(join(home, "key"), "utf8").trim()
  const ownerCookie1 = cookieOf(await stay(`/open/${key}`), "ichor")
  const ownerCookie2 = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie1 && ownerCookie2, "Owner sign-in failed")

  wsOwner1 = openWs(ownerCookie1)
  wsOwner2 = openWs(ownerCookie2)
  await wsOwner1.until("Owner 1 hello", m => m.hello && m)
  await wsOwner2.until("Owner 2 hello", m => m.hello && m)

  // Sign in a real member of Lantern via OAuth.
  const joinStart = await stay("/auth/login")
  const loginCookie = cookieOf(joinStart, "ichor-login")
  oauthAsked = new URL(joinStart.headers.get("location") ?? baseUrl).searchParams
  const cb = await stay(`/auth/callback?code=1&state=${oauthAsked.get("state")}`, { headers: { cookie: loginCookie } })
  const guestCookie = cookieOf(cb, "ichor")
  need(cb.status === 303 && guestCookie, "Member sign-in failed")
  wsGuest = openWs(guestCookie)
  const guestHello = await wsGuest.until("Member hello", m => m.hello && m)
  eq(guestHello.me.role, "member", "Member role mismatch")

  need(guestHello.docs.quest.some((q: Quest) => q.id === qWs.id), "Member must receive the shared quest")
  need(!guestHello.docs.quest.some((q: Quest) => "questions" in q), "Member received agent questions")
  need(!guestHello.docs.message.some((m: MessageDoc) => m.question), "Member received an agent question message")

  // 3a. Guest sends WS `answer` -> refused; question stays open.
  wsGuest.send("answer", { quest: qWs.id, question: "q-ws-q1", text: "Guest answer" })
  const guestRefused = await wsGuest.until("Guest refusal", m => typeof m.wrong === "string" && m.wrong)
  eq(guestRefused, "Only the owner can do that.", "Guest answer order must be refused")

  // 3b. Owner 1 sends WS `answer` -> stored once, and Owner 2 session receives the updated quest with the answer!
  wsOwner2.seen.length = 0
  wsOwner1.send("answer", { quest: qWs.id, question: "q-ws-q1", text: "Banner at the top" })
  const owner2Update = await wsOwner2.until<Quest>(
    "Owner 2 did not receive answered quest",
    m => m.kind === "quest" && m.doc?.id === qWs.id && m.doc.questions?.[0]?.state === "answered" && m.doc,
  )
  eq(owner2Update.questions![0]!.answer, "Banner at the top", "Owner 2 received wrong answer")
  eq(owner2Update.questions![0]!.by, "owner", "Owner 2 received wrong by")

  // 3c. Owner 1 sends a second WS `answer` -> refused in plain words, stored answer unchanged.
  wsOwner1.seen.length = 0
  wsOwner1.send("answer", { quest: qWs.id, question: "q-ws-q1", text: "Second try" })
  const secondRefused = await wsOwner1.until("Second WS answer refusal", m => typeof m.wrong === "string" && m.wrong)
  eq(secondRefused, "This question was already answered.", "Second WS answer refusal text")
  const afterSecond = await (await fetch(`${baseUrl}/api/quest/${qWs.id}`, { headers: { authorization: `Bearer ${key}` } })).json() as Quest
  eq(afterSecond.questions![0]!.answer, "Banner at the top", "Second WS answer must not overwrite stored answer")

  // 3d. HTTP API POST /api/quest/<ref> { what: "answer", question, text }: unauthorized refused, first stored, second refused, Owner 2 receives update.
  const noAuth = await fetch(`${baseUrl}/api/quest/${qApi.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ what: "answer", question: "q-api-q1", text: "Nope" }),
  })
  eq(noAuth.status, 401, "POST /api/quest answer without bearer must be 401")

  wsOwner2.seen.length = 0
  const apiOk = await fetch(`${baseUrl}/api/quest/${qApi.id}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ what: "answer", question: "q-api-q1", text: "Keep it dark" }),
  })
  eq(apiOk.status, 200, "First API answer must succeed")
  const apiDoc = await apiOk.json() as Quest
  eq(apiDoc.questions![0]!.state, "answered", "API answer state")
  eq(apiDoc.questions![0]!.answer, "Keep it dark", "API answer text")
  eq(apiDoc.questions![0]!.by, "owner", "API answer by")

  const owner2Api = await wsOwner2.until<Quest>(
    "Owner 2 did not receive API-answered quest",
    m => m.kind === "quest" && m.doc?.id === qApi.id && m.doc.questions?.[0]?.state === "answered" && m.doc,
  )
  eq(owner2Api.questions![0]!.answer, "Keep it dark", "Owner 2 API broadcast mismatch")

  const apiSecond = await fetch(`${baseUrl}/api/quest/${qApi.id}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ what: "answer", question: "q-api-q1", text: "Overwrite attempt" }),
  })
  eq(apiSecond.status, 400, "Second API answer must be 400")
  const apiSecondBody = await apiSecond.json() as { wrong?: string }
  eq(apiSecondBody.wrong, "This question was already answered.", "Second API answer plain error")
  const apiCheck = await (await fetch(`${baseUrl}/api/quest/${qApi.id}`, { headers: { authorization: `Bearer ${key}` } })).json() as Quest
  eq(apiCheck.questions![0]!.answer, "Keep it dark", "Second API answer must not change stored answer")

  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  const url = baseUrl + "/api/quest/" + protectedQuest.id
  const value = "violet river meadow"
  const replies: string[] = []
  for (const question of protectedQuestions) {
    const payload = { quest: protectedQuest.id, question: question.id, text: value }
    const refused = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, what: "answer" }) })
    eq(refused.status, 400, "HTTP must refuse arbitrary credential text")
    need((await refused.text()).includes(SECRET_NOTICE), "HTTP refusal must point to Settings")
    wsOwner1.seen.length = 0
    wsOwner1.send("answer", payload)
    await wsOwner1.until("Missing WS Settings refusal", m => m.wrong?.includes(SECRET_NOTICE))
    wsOwner1.seen.length = 0
    wsOwner1.send("agent.say", { quest: protectedQuest.id, thread: question.thread, text: value })
    await wsOwner1.until("Agent message must not bypass Settings", m => m.wrong?.includes(SECRET_NOTICE))
    const reply = await fetch(baseUrl + "/api/say", {
      method: "POST", headers, body: JSON.stringify({ project: pDoc.id, text: value, re: { message: "ask-" + question.id } }),
    })
    const note = await reply.json() as MessageDoc
    eq(note.text, "(hidden)", "Conversation must hide even ordinary-looking credential replies")
    replies.push(note.id)
  }
  const policyUrl = baseUrl + "/api/quest/" + policyQuest.id
  const policySecretRefused = await fetch(policyUrl, {
    method: "POST", headers, body: JSON.stringify({ what: "answer", question: "policy-q1", text: "sk_live_1234567890abcdef123456" }),
  })
  eq(policySecretRefused.status, 400, "Secret-looking reply to ordinary policy question must still be 400")
  need((await policySecretRefused.text()).includes(SECRET_NOTICE), "Secret-looking reply refusal must point to Settings")
  const policyRes1 = await fetch(policyUrl, {
    method: "POST", headers, body: JSON.stringify({ what: "answer", question: "policy-q1", text: "15 minutes" }),
  })
  eq(policyRes1.status, 200, "Password reset expiry policy must accept 15 minutes with HTTP 200")
  const policyRes2 = await fetch(policyUrl, {
    method: "POST", headers, body: JSON.stringify({ what: "answer", question: "policy-q2", text: "Yes" }),
  })
  eq(policyRes2.status, 200, "API key requirement policy must accept Yes with HTTP 200")
  const policyChat = await fetch(baseUrl + "/api/say", {
    method: "POST", headers, body: JSON.stringify({ project: pDoc.id, text: "15 minutes", re: { message: "ask-policy-q1" } }),
  })
  const policyChatNote = await policyChat.json() as MessageDoc
  eq(policyChatNote.text, "15 minutes", "Conversation reply to ordinary password policy question must not be hidden")

  async function checkRefusals() {
    const state = await (await fetch(url, { headers })).json() as Quest
    eq(state.questions?.length, protectedQuestions.length, "Missing protected question")
    need(state.questions?.every(x => x.state === "open" && !x.answer && !x.sent), "Restricted question answered or sent")
    need(!JSON.stringify(state).includes(value), "Submitted credential retained in quest or events")
    for (const id of replies) {
      const stored = await fetch(baseUrl + "/api/message/" + id, { headers })
      const note = await stored.json() as MessageDoc
      need(stored.ok && note.text === "(hidden)" && !JSON.stringify(note).includes(value), "Stored conversation leaked a reply")
    }
    const policyState = await (await fetch(policyUrl, { headers })).json() as Quest
    eq(policyState.questions?.[0]?.answer, "15 minutes", "Password reset expiry answer must survive restart")
    eq(policyState.questions?.[1]?.answer, "Yes", "API key requirement answer must survive restart")
    const policyStored = await fetch(baseUrl + "/api/message/" + policyChatNote.id, { headers })
    eq((await policyStored.json() as MessageDoc).text, "15 minutes", "Ordinary policy conversation reply must survive restart")
  }
  await checkRefusals()
  app.kill()
  await app.exited
  app = startApp()
  await waitForApp()
  await checkRefusals()
  console.log("Credential refusals survived restart without answers, deliveries or stored reply text.")
  const unrelated = "Please stop quest 9 and explain what happened."
  const other = await fetch(baseUrl + "/api/say", {
    method: "POST", headers, body: JSON.stringify({ project: pDoc.id, text: unrelated }),
  })
  eq((await other.json() as MessageDoc).text, unrelated, "Unrelated owner note must survive")
  const fixed = await fetch(url, { method: "POST", headers, body: JSON.stringify({
    what: "answer", question: protectedQuestions[0]!.id, text: SECRET_CHOICES[1],
  }) })
  eq(fixed.status, 200, "Settings choice accepted")

  const primary = await fetch(baseUrl + "/api/quest/" + primaryQuest.id, {
    method: "POST", headers, body: JSON.stringify({ what: "answer", question: "primary-q1", text: "customer_id" }),
  })
  eq(primary.status, 200, "Primary key accepts free text")
  eq((await primary.json() as Quest).questions?.[0]?.answer, "customer_id", "Primary key answer preserved")

  const pinRes = await fetch(`${baseUrl}/api/quest/${pinQuest.id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ what: "answer", question: "q-pin-q1", text: "Yes" }),
  })
  eq(pinRes.status, 200, "Pinning action question must accept Yes with HTTP 200")
  const pinAfter = await (await fetch(`${baseUrl}/api/quest/${pinQuest.id}`, { headers })).json() as Quest
  eq(pinAfter.questions?.[0]?.answer, "Yes", "Pinning action question must store Yes")

  // 3e. CLI deploy/ichor.ts: watch prints question in full and exits 3; quest shows question; answer handles 1 and 2 open questions.
  const cliEnv = { PATH: process.env.PATH!, HOME: home, ICHOR_URL: baseUrl, ICHOR_KEY: key }
  const cliWatch = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "watch", "Q3"], { cwd: REPO, env: cliEnv, stdout: "pipe", stderr: "pipe" })
  eq(cliWatch.exitCode, 3, `ichor watch on open question must exit 3, got ${cliWatch.exitCode}`)
  const watchOut = new TextDecoder().decode(cliWatch.stdout)
  need(watchOut.includes("Compact or wide cards?") && watchOut.includes("- Compact") && watchOut.includes("- Wide"),
    `ichor watch must show open question in full:\n${watchOut}`)

  const cliQuest = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "quest", "Q3"], { cwd: REPO, env: cliEnv, stdout: "pipe", stderr: "pipe" })
  eq(cliQuest.exitCode, 0, "ichor quest Q3 failed")
  const cliQuestJson = JSON.parse(new TextDecoder().decode(cliQuest.stdout)) as Quest
  eq(cliQuestJson.questions?.[0]?.parts[0]?.text, "Compact or wide cards?", "ichor quest must include open question in full")

  const cliMultiAsk = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "answer", "Q4", "Yes"], { cwd: REPO, env: cliEnv, stdout: "pipe", stderr: "pipe" })
  eq(cliMultiAsk.exitCode, 2, "ichor answer on quest with 2 open questions without number must exit 2")
  const multiErr = new TextDecoder().decode(cliMultiAsk.stderr)
  need(multiErr.includes("Include timestamps?") && multiErr.includes("Which export format?"),
    `ichor answer with several open questions must list them and ask for the number:\n${multiErr}`)

  const cliMultiPick = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "answer", "Q4", "2", "Markdown"], { cwd: REPO, env: cliEnv, stdout: "pipe", stderr: "pipe" })
  eq(cliMultiPick.exitCode, 0, `ichor answer Q4 2 Markdown failed: ${new TextDecoder().decode(cliMultiPick.stderr)}`)
  const q4After = await (await fetch(`${baseUrl}/api/quest/q-cli-two`, { headers: { authorization: `Bearer ${key}` } })).json() as Quest
  eq(q4After.questions![0]!.state, "open", "Q4 question 1 must remain open")
  eq(q4After.questions![1]!.state, "answered", "Q4 question 2 must be answered")
  eq(q4After.questions![1]!.answer, "Markdown", "Q4 question 2 answer text")

  const cliSingle = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "answer", "Q3", "Compact"], { cwd: REPO, env: cliEnv, stdout: "pipe", stderr: "pipe" })
  eq(cliSingle.exitCode, 0, `ichor answer Q3 Compact failed: ${new TextDecoder().decode(cliSingle.stderr)}`)
  const q3After = await (await fetch(`${baseUrl}/api/quest/q-cli-one`, { headers: { authorization: `Bearer ${key}` } })).json() as Quest
  eq(q3After.questions![0]!.state, "answered", "Q3 question must be answered")
  eq(q3After.questions![0]!.answer, "Compact", "Q3 answer text")

  console.log("All question page, counter, WebSocket order, API and CLI checks passed.")
} finally {
  wsOwner1?.ws.close()
  wsOwner2?.ws.close()
  wsGuest?.ws.close()
  app.kill()
  await app.exited
  fakeTs.stop(true)
  ts.close()
}
