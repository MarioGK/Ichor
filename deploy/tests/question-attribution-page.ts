/**
 * Responsive browser fixture for shared QuestionCard answer/correction attribution across:
 * - Active quest QuestionCard (multiple named Owners + successive corrections + long name)
 * - Completed quest view (QuestPageView state: "delivered")
 * - Targeted chat (Message rendering QuestionCard)
 * - Board card (QuestCardView full: true)
 * - Sensitive answered question (secret: true, fixed Settings choice, no input or leak)
 * - Unknown history fallback (neutral "Answered", never "Answered by you")
 * - God answer (preserves "Answered by the God" and reason)
 * - Open question card (action buttons visible and >= 44px high)
 * - Reconnect toggle (offline -> online keeps attribution intact)
 *
 * Captures full-page screenshots at 360x740 (touch), 390x844 (touch), and 1440x900 (desktop)
 * under $HOME/ichor/shots/question-attribution/ for independent visual inspection.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "../..")
const REQUIRE_BROWSER = process.argv.includes("--require-browser")
const SHOTS_DIR = join(homedir(), "ichor", "shots", "question-attribution")

const VIEWPORTS = [
  { name: "360", width: 360, height: 740, mobile: true, touch: true, scale: 2 },
  { name: "390", width: 390, height: 844, mobile: true, touch: true, scale: 3 },
  { name: "1440", width: 1440, height: 900, mobile: false, touch: false, scale: 1 },
] as const

const LONG_NAME = "Maximilian Bartholomew Alexandrov-Featherstonehaugh-O'Sullivan"

const entrySource = `
import React, { useState } from "react"
import { createRoot } from "react-dom/client"
import ${JSON.stringify(resolve(REPO, "src/web/design/tokens.css"))}
import ${JSON.stringify(resolve(REPO, "src/web/game/kit.css"))}
import { QuestionCard, SECRET_CHOICES, type QuestionAnswerAttribution } from ${JSON.stringify(resolve(REPO, "src/web/game/question.tsx"))}
import { QuestCardView } from ${JSON.stringify(resolve(REPO, "src/web/game/board.tsx"))}
import { Message } from ${JSON.stringify(resolve(REPO, "src/web/game/chat.tsx"))}
import { QuestPageView } from ${JSON.stringify(resolve(REPO, "src/web/game/quest.tsx"))}

const NOW = Date.now()
const T1 = NOW - 4 * 3600_000
const T2 = NOW - 2 * 3600_000
const T3 = NOW - 25 * 60_000

const project = {
  id: "p-attr",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
}

const longName = ${JSON.stringify(LONG_NAME)}
const attribution: QuestionAnswerAttribution[] = [
  { name: "Alice Mercer", role: "global", action: "answered", at: T1 },
  { name: longName, role: "project", action: "corrected", at: T2 },
  { name: "Nadia Benali", role: "global", action: "corrected", at: T3 },
]

const sharedQuestion = {
  id: "q-attr-shared",
  n: 1,
  who: "task",
  task: 1,
  thread: "thr-attr-1",
  server: "north",
  at: T1 - 15 * 60_000,
  parts: [{ text: "How should reading reminders appear when a study session finishes?", choices: ["Top banner", "Inline note"] }],
  about: "other",
  kind: "asked",
  state: "answered",
  by: "owner",
  answer: "Use a top banner with a quiet close control and remember the choice.",
  ended: T3,
  answerAttribution: attribution,
}

const unknownQuestion = {
  id: "q-attr-unknown",
  n: 2,
  who: "leader",
  thread: "thr-attr-2",
  server: "north",
  at: T1 - 10 * 60_000,
  parts: [{ text: "Keep dark borders across cards?", choices: ["Keep dark", "Soften"] }],
  about: "other",
  kind: "asked",
  state: "answered",
  by: "owner",
  answer: "Keep dark",
  ended: T2,
}

const godQuestion = {
  id: "q-attr-god",
  n: 3,
  who: "task",
  task: 2,
  thread: "thr-attr-3",
  server: "north",
  at: T1 - 8 * 60_000,
  parts: [{ text: "Should lists open newest first?", choices: ["Newest first", "Oldest first"] }],
  about: "other",
  kind: "asked",
  state: "answered",
  by: "god",
  why: "Workspace notes specify newest first for all history views.",
  answer: "Newest first",
  ended: T1,
  answerAttribution: [{ name: "Should Not Appear", role: "global", action: "answered", at: T1 }],
}

const secretQuestion = {
  id: "q-attr-secret",
  n: 4,
  who: "task",
  task: 3,
  thread: "thr-attr-4",
  server: "north",
  at: T1 - 5 * 60_000,
  parts: [{ text: "What is the webhook signing secret?", choices: [...SECRET_CHOICES] }],
  about: "keys",
  secret: true,
  kind: "asked",
  state: "answered",
  by: "owner",
  answer: SECRET_CHOICES[1],
  ended: T2,
  answerAttribution: [{ name: "Elena Rostova", role: "project", action: "answered", at: T2 }],
}

const openQuestion = {
  id: "q-attr-open",
  n: 5,
  who: "leader",
  thread: "thr-attr-5",
  server: "north",
  at: NOW - 5 * 60_000,
  parts: [{ text: "Keep the archive button inside Details?", choices: ["Keep inside Details", "Show on top row"] }],
  about: "other",
  kind: "asked",
  state: "open",
}

const activeQuest = {
  id: "q-active",
  n: 94,
  project: project.id,
  title: "Show who answered or corrected a quest question",
  goal: "Display verified answer attribution across surfaces.",
  state: "working",
  round: 1,
  at: T1 - 30 * 60_000,
  questions: [sharedQuestion],
}

const completedQuest = {
  ...activeQuest,
  id: "q-completed",
  state: "delivered",
  ended: NOW - 60_000,
}

const chatMsg = {
  id: "ask-q-attr-shared",
  project: project.id,
  from: "god",
  text: "Quest 94 asks about reading reminders.",
  asks: true,
  quest: activeQuest.id,
  question: sharedQuestion.id,
  at: sharedQuestion.at,
}

const noop = () => true

function Fixture() {
  const [connected, setConnected] = useState(true)
  return (
    <main
      style={{
        minHeight: "100vh",
        background: "var(--ground)",
        color: "var(--text)",
        padding: "var(--space-3)",
        display: "grid",
        gap: "var(--space-4)",
        boxSizing: "border-box",
        maxWidth: "100%",
        overflowX: "hidden",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)", alignItems: "center" }}>
        <button
          type="button"
          data-test="toggle-connect"
          onClick={() => setConnected(c => !c)}
          style={{
            minHeight: "var(--tap)",
            padding: "0 var(--space-3)",
            background: "var(--plate-2)",
            color: "var(--text)",
            border: "1px solid var(--seam-2)",
            borderRadius: "var(--round)",
            fontSize: "var(--size-2)",
            fontWeight: 650,
          }}
        >
          {connected ? "Simulate offline" : "Simulate reconnect"}
        </button>
        <span data-test="connection-state" style={{ color: "var(--dim)", fontSize: "var(--size-2)" }}>
          {connected ? "connected" : "offline"}
        </span>
      </div>

      <section data-surface="active-card" aria-label="Active quest question">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Active quest question</h2>
        <QuestionCard
          question={sharedQuestion}
          quest={activeQuest}
          projectName={project.name}
          questHref={"#w/" + project.id + "/quest/" + activeQuest.id}
          owner
          connected={connected}
          onAnswer={noop}
        />
      </section>

      <section data-surface="targeted-chat" aria-label="Targeted chat">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Targeted chat</h2>
        <Message
          m={chatMsg}
          users={[]}
          projects={[project]}
          quests={[activeQuest]}
          media={[]}
          messages={[chatMsg]}
          connected={connected}
          needsAnswer={false}
        />
      </section>

      <section data-surface="board-card" aria-label="Board card">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Board card</h2>
        <QuestCardView
          q={activeQuest}
          tasks={[]}
          project={project}
          owner
          full
          connected={connected}
          tell={noop}
          now={NOW}
        />
      </section>

      <section data-surface="completed-quest" aria-label="Completed quest">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Completed quest</h2>
        <QuestPageView
          q={completedQuest}
          tasks={[]}
          quests={[completedQuest]}
          allTasks={[]}
          project={project}
          leaders={[]}
          users={[]}
          media={[]}
          backTo={"w/" + project.id + "/board"}
          backLabel="Back to board"
          backShort="Board"
          target="details"
          now={NOW}
          connected={connected}
          tell={noop}
        />
      </section>

      <section data-surface="sensitive-answer" aria-label="Sensitive answer">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Sensitive answer</h2>
        <QuestionCard
          question={secretQuestion}
          quest={activeQuest}
          owner
          connected={connected}
          onAnswer={noop}
        />
      </section>

      <section data-surface="unknown-history" aria-label="Unknown history">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Unknown history</h2>
        <QuestionCard
          question={unknownQuestion}
          quest={activeQuest}
          owner
          connected={connected}
          onAnswer={noop}
        />
      </section>

      <section data-surface="god-answer" aria-label="God answer">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>God answer</h2>
        <QuestionCard
          question={godQuestion}
          quest={activeQuest}
          owner
          connected={connected}
          onAnswer={noop}
        />
      </section>

      <section data-surface="open-question" aria-label="Open question">
        <h2 style={{ margin: "0 0 var(--space-2)", fontSize: "var(--size-3)", color: "var(--silver)" }}>Open question</h2>
        <QuestionCard
          question={openQuestion}
          quest={activeQuest}
          owner
          connected={connected}
          onAnswer={noop}
        />
      </section>
    </main>
  )
}

createRoot(document.getElementById("app")!).render(<Fixture />)
`

const chromium = findChromium()
if (!chromium) {
  if (REQUIRE_BROWSER) throw new Error("Chromium is required for question-attribution-page.ts but was not found.")
  console.log("Skipped question-attribution-page.ts: Chromium is not installed.")
  process.exit(0)
}

const work = mkdtempSync(join(tmpdir(), "ichor-qattr-page-"))
const entry = join(work, "entry.tsx")
writeFileSync(entry, entrySource)
mkdirSync(SHOTS_DIR, { recursive: true })

const server = await serveModule({
  entry,
  title: "Question Attribution Fixture",
  bodyHtml: '<div id="app"></div>',
})

try {
  await withPage(async page => {
    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height, mobile: vp.mobile, touch: vp.touch, scale: vp.scale })
      await page.goto(server.url)
      await page.waitFor(`!!document.querySelector('[data-surface="active-card"] .gask-attribution')`, { label: "active attribution rendered" })

      const checkLayout = async (phase: string) => {
        const res = await page.eval<{
          docOverflow: boolean
          docScrollW: number
          innerW: number
          badCards: string[]
          badTimes: string[]
          badOpenTargets: string[]
          activeText: string
          chatText: string
          boardText: string
          completedText: string
          sensitiveHasInput: boolean
          sensitiveText: string
          unknownText: string
          godText: string
        }>(`(() => {
          const innerW = window.innerWidth
          const docScrollW = document.documentElement.scrollWidth
          const badCards = []
          const badTimes = []
          for (const card of document.querySelectorAll('.gask')) {
            if (card.scrollWidth > card.clientWidth + 1) {
              badCards.push(card.dataset.question + ':' + card.scrollWidth + '>' + card.clientWidth)
            }
            const cardRect = card.getBoundingClientRect()
            for (const item of card.querySelectorAll('.gask-attribution-item')) {
              const r = item.getBoundingClientRect()
              if (r.width <= 0 || r.height <= 0 || r.right > cardRect.right + 1) {
                badCards.push((card.dataset.question || 'card') + ':item-clip:' + Math.round(r.right) + '>' + Math.round(cardRect.right))
              }
            }
            for (const t of card.querySelectorAll('time.gask-attribution-time')) {
              const r = t.getBoundingClientRect()
              if (!t.getAttribute('datetime') || r.width <= 0 || r.height <= 0 || r.right > cardRect.right + 1) {
                badTimes.push((card.dataset.question || 'card') + ':time:' + t.textContent)
              }
            }
          }
          const badOpenTargets = []
          for (const btn of document.querySelectorAll('[data-surface="open-question"] button')) {
            const r = btn.getBoundingClientRect()
            if (r.height < 43.5 || r.width <= 0 || r.right > innerW + 1) {
              badOpenTargets.push(btn.textContent + ':' + Math.round(r.width) + 'x' + Math.round(r.height))
            }
          }
          const active = document.querySelector('[data-surface="active-card"]')
          const chat = document.querySelector('[data-surface="targeted-chat"]')
          const board = document.querySelector('[data-surface="board-card"]')
          const completed = document.querySelector('[data-surface="completed-quest"]')
          const sensitive = document.querySelector('[data-surface="sensitive-answer"]')
          const unknown = document.querySelector('[data-surface="unknown-history"]')
          const god = document.querySelector('[data-surface="god-answer"]')
          return {
            docOverflow: docScrollW > innerW + 1,
            docScrollW,
            innerW,
            badCards,
            badTimes,
            badOpenTargets,
            activeText: active?.textContent ?? '',
            chatText: chat?.textContent ?? '',
            boardText: board?.textContent ?? '',
            completedText: completed?.textContent ?? '',
            sensitiveHasInput: !!sensitive?.querySelector('input, textarea'),
            sensitiveText: sensitive?.textContent ?? '',
            unknownText: unknown?.textContent ?? '',
            godText: god?.textContent ?? '',
          }
        })()`)

        assert.equal(res.docOverflow, false, `${vp.name}/${phase}: horizontal overflow ${res.docScrollW} > ${res.innerW}`)
        assert.deepEqual(res.badCards, [], `${vp.name}/${phase}: card clipping/overflow ${JSON.stringify(res.badCards)}`)
        assert.deepEqual(res.badTimes, [], `${vp.name}/${phase}: time markup/clipping ${JSON.stringify(res.badTimes)}`)
        assert.deepEqual(res.badOpenTargets, [], `${vp.name}/${phase}: open question tap targets ${JSON.stringify(res.badOpenTargets)}`)

        for (const [label, text] of [
          ["active-card", res.activeText],
          ["targeted-chat", res.chatText],
          ["board-card", res.boardText],
          ["completed-quest", res.completedText],
        ] as const) {
          const p1 = text.indexOf("Alice Mercer")
          const p2 = text.indexOf(LONG_NAME)
          const p3 = text.indexOf("Nadia Benali")
          assert.ok(p1 >= 0 && p2 > p1 && p3 > p2, `${vp.name}/${phase}/${label}: ordered names missing`)
          assert.ok(text.includes("Global owner") && text.includes("Project Owner"), `${vp.name}/${phase}/${label}: roles missing`)
          assert.ok(text.includes("Answered") && text.includes("Corrected"), `${vp.name}/${phase}/${label}: action labels missing`)
          assert.ok(!text.includes("Answered by you"), `${vp.name}/${phase}/${label}: viewer-based label leaked`)
        }

        assert.equal(res.sensitiveHasInput, false, `${vp.name}/${phase}: sensitive answered card exposed input`)
        assert.ok(res.sensitiveText.includes("Elena Rostova") && res.sensitiveText.includes("Project Owner"), `${vp.name}/${phase}: sensitive card missing attribution`)
        assert.ok(res.unknownText.includes("Answered") && !res.unknownText.includes("Answered by you"), `${vp.name}/${phase}: unknown history must stay neutral`)
        assert.ok(res.godText.includes("Answered by the God") && !res.godText.includes("Should Not Appear"), `${vp.name}/${phase}: God answer altered`)
      }

      await checkLayout("initial")
      await page.shot(join(SHOTS_DIR, `${vp.name}.png`), { fullPage: true })

      // Simulate offline then reconnect and verify attribution remains intact.
      await page.eval(`document.querySelector('[data-test="toggle-connect"]').click()`)
      await page.waitFor(`document.querySelector('[data-test="connection-state"]')?.textContent === 'offline'`, { label: "offline state" })
      await checkLayout("offline")

      await page.eval(`document.querySelector('[data-test="toggle-connect"]').click()`)
      await page.waitFor(`document.querySelector('[data-test="connection-state"]')?.textContent === 'connected'`, { label: "reconnected state" })
      await checkLayout("reconnected")
    }
  })
  console.log(`Question attribution browser fixture passed at 360, 390, and 1440 px. Shots: ${SHOTS_DIR}`)
} finally {
  server.close()
  rmSync(work, { recursive: true, force: true })
}
