/**
 * Verifies that the chat row (QuestLineView), chat head (GodHead), board card (QuestCardView),
 * map (src/web/atlas/index.tsx), and StepLine (src/web/now.tsx) all read the shared 30-second
 * clock from useSlowClock() in src/web/game/kit.tsx rather than Date.now() or 60-second rounding.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { eta, say, usual, type QuestEta, type Usual } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"
import { leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function decodeHtml(s: string): string {
  return s
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&")
}

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

const CLOCK_NOW = Math.floor(NOW / 30_000) * 30_000
const LATER_NOW = NOW + 20 * 60_000
const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualFull: Usual = usual(quests, tasks, project.id, { live: !!project.live })
const noopTell = () => true

// Find an open running made-up quest whose eta().short differs between CLOCK_NOW and NOW + 20 min.
let found: { q: Quest; expected: QuestEta & { short: string }; later: QuestEta & { short: string } } | undefined

for (const q of quests) {
  if (q.project !== project.id || q.help) continue
  const qTasks = tasks.filter(t => t.quest === q.id)
  const stClock = say(q, qTasks, {
    ask: project.push === "ask",
    live: !!project.live,
    title: titleOf,
    now: CLOCK_NOW,
  })
  const stLater = say(q, qTasks, {
    ask: project.push === "ask",
    live: !!project.live,
    title: titleOf,
    now: LATER_NOW,
  })
  if (stClock.group !== "run" || stLater.group !== "run") continue
  const eClock = eta(q, qTasks, usualFull, { now: CLOCK_NOW, live: !!project.live })
  const eLater = eta(q, qTasks, usualFull, { now: LATER_NOW, live: !!project.live })
  if (eClock?.known && eClock.short && eLater?.known && eLater.short && eClock.short !== eLater.short) {
    found = {
      q,
      expected: { ...eClock, short: eClock.short },
      later: { ...eLater, short: eLater.short },
    }
    break
  }
}

need(
  found,
  "expected an open running made-up quest whose eta().short differs between NOW and NOW + 20 min",
)
const { q: target, expected, later } = found
need(
  expected.short !== later.short,
  `expected eta().short to differ between CLOCK_NOW (${expected.short}) and LATER_NOW (${later.short})`,
)

const targetTasks = tasks.filter(t => t.quest === target.id)
const delivered = quests.filter(q => q.state === "delivered")

const realDateNow = Date.now
try {
  // Set Date.now BEFORE loading kit.tsx, chat.tsx, and board.tsx so kit.tsx seeds its shared clock with NOW.
  Date.now = () => NOW
  await import("../../src/web/game/kit.tsx")
  const { GodHead, QuestLineView } = await import("../../src/web/game/chat.tsx")
  const { QuestCardView } = await import("../../src/web/game/board.tsx")

  // Move Date.now 20 minutes forward and render without `now`: all must still show the shared clock estimate.
  Date.now = () => LATER_NOW

  const chatRowHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: target,
    tasks: targetTasks,
    hero: target.hero ? leaderById.get(target.hero) : undefined,
    project,
    usualMap: usualFull,
    titleOf,
    owner: true,
    tell: noopTell,
  }))

  const headHtml = renderToStaticMarkup(createElement(GodHead, {
    project,
    gods: [project],
    quests: [...delivered, target],
    tasks,
    usualMap: usualFull,
    thinking: [],
    onBack: () => {},
    onBoard: () => {},
  }))

  const boardHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q: target,
    tasks: targetTasks,
    hero: target.hero ? leaderById.get(target.hero) : undefined,
    project,
    allQuests: quests,
    usualMap: usualFull,
    titleOf,
    owner: true,
    full: true,
    tell: noopTell,
  }))

  const chatRowMatch = /<span class="gchat-qrow-eta"[^>]*>([^<]+)<\/span>/.exec(chatRowHtml)
  const headLineMatch = /<span class="gchat-head-line"[^>]*>[^<]*next live in ([^<]+)<\/span>/.exec(headHtml)
  const headChipMatch = /<span class="gchat-hud-chip-k">ETA<\/span><span class="gchat-hud-chip-v">([^<]+)<\/span>/.exec(headHtml)
  const boardRowMatch = /<span class="gb-row-eta">·\s*([^<]+)<\/span>/.exec(boardHtml)

  const chatRowEta = chatRowMatch ? decodeHtml(chatRowMatch[1]!).trim() : undefined
  const headLineEta = headLineMatch ? decodeHtml(headLineMatch[1]!).trim() : undefined
  const headChipEta = headChipMatch ? decodeHtml(headChipMatch[1]!).trim() : undefined
  const boardRowEta = boardRowMatch ? decodeHtml(boardRowMatch[1]!).trim() : undefined

  need(
    chatRowEta === expected.short,
    `QuestLineView must show shared-clock eta "${expected.short}", got "${chatRowEta ?? "<missing>"}" (Date.now estimate was "${later.short}")`,
  )
  need(
    headLineEta === expected.short,
    `GodHead summary line must show shared-clock eta "${expected.short}", got "${headLineEta ?? "<missing>"}" (Date.now estimate was "${later.short}")`,
  )
  need(
    headChipEta === expected.short,
    `GodHead ETA chip must show shared-clock eta "${expected.short}", got "${headChipEta ?? "<missing>"}" (Date.now estimate was "${later.short}")`,
  )
  need(
    boardRowEta === expected.short,
    `board QuestCardView must show shared-clock eta "${expected.short}", got "${boardRowEta ?? "<missing>"}" (Date.now estimate was "${later.short}")`,
  )
  need(hasText(boardHtml, expected.text), `board QuestCardView EtaLine must show shared-clock eta().text "${expected.text}"`)
  need(
    chatRowEta === boardRowEta && headLineEta === boardRowEta && headChipEta === boardRowEta,
    `chat row (${chatRowEta}), chat head (${headLineEta} / ${headChipEta}), and board card (${boardRowEta}) must show the same words`,
  )
} finally {
  Date.now = realDateNow
}

// Map (src/web/atlas/index.tsx) needs a browser to render; verify in source that etaNow comes from useSlowClock()
// and that no 60_000 clock rounding remains.
const atlasPath = join(import.meta.dir, "..", "..", "src", "web", "atlas", "index.tsx")
const atlasSrc = readFileSync(atlasPath, "utf8")
need(
  /import\s*\{[^}]*\buseSlowClock\b[^}]*\}\s*from\s*["']\.\.\/game\/kit\.tsx["']/.test(atlasSrc),
  "src/web/atlas/index.tsx must import useSlowClock from ../game/kit.tsx",
)
need(
  /\bconst\s+etaNow\s*=\s*useSlowClock\s*\(\s*\)/.test(atlasSrc),
  "src/web/atlas/index.tsx must set etaNow from useSlowClock()",
)
need(
  !/Math\.(?:floor|round|ceil)\([^)]*60_000\)/.test(atlasSrc) && !/\bclockNow\s*\/\s*60_000\b/.test(atlasSrc),
  "src/web/atlas/index.tsx must not round the clock to 60_000",
)

// Also verify src/web/now.tsx StepLine uses useSlowClock() for live eta().
const nowPath = join(import.meta.dir, "..", "..", "src", "web", "now.tsx")
const nowSrc = readFileSync(nowPath, "utf8")
need(
  /import\s*\{[^}]*\buseSlowClock\b[^}]*\}\s*from\s*["']\.\/game\/kit\.tsx["']/.test(nowSrc)
    && /\buseSlowClock\s*\(\s*\)/.test(nowSrc),
  "src/web/now.tsx must use useSlowClock() for live eta()",
)

console.log(`eta-clock checks passed (${target.id}: "${expected.short}" at shared clock vs "${later.short}" at Date.now; map and now.tsx use useSlowClock).`)
