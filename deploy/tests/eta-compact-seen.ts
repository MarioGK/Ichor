/**
 * Compact board and chat estimates report the exact quest and short wording only when visible.
 * Exercises the real QuestCardView and QuestLineView in Chromium with controlled visibility,
 * including reused rows, revisions, fallback/unknown/guest/aggregate exclusions, and compact-first-then-full.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")
const read = (path: string) => readFileSync(join(REPO, path), "utf8")

need(
  await Bun.file(new URL("../../src/web/eta-seen.ts", import.meta.url)).exists(),
  "src/web/eta-seen.ts must exist",
)
const { etaSeenRef } = await import("../../src/web/eta-seen.ts")

const boardSrc = read("src/web/game/board/quest-card.tsx")
const partsSrc = read("src/web/game/board/card-parts.tsx")
const lineSrc = read("src/web/game/chat/quest-line.tsx")
need(typeof etaSeenRef === "function", "src/web/eta-seen.ts must export etaSeenRef")
need(boardSrc.includes("shortPresentation") && boardSrc.includes("etaQuest"), "quest-card.tsx must pass shortPresentation?.quest through the compact row")
need(partsSrc.includes("etaSeenRef") && partsSrc.includes('"short"'), 'card-parts.tsx must attach etaSeenRef(..., "short", ...)')
need(lineSrc.includes("etaSeenRef") && lineSrc.includes("shortPresentation"), "quest-line.tsx must attach etaSeenRef from shortPresentation")
console.log("ETA compact seen static wiring checks passed.")

if (!findChromium()) {
  console.log("ETA compact seen browser checks skipped (Chromium not found).")
  process.exit(0)
}

type Logged = {
  quest?: unknown
  form?: unknown
  text?: unknown
  keys?: string[]
  type?: string | null
  method?: string
}
type Meta = {
  questA: string
  questB: string
  now: number
  baseTarget?: "live" | "done"
  baseShort?: string
  baseFull?: string
  otherShort?: string
  revNow: number
  revShort?: string
  fallbackText?: string
}
type Rendered = {
  same?: boolean
  observers?: number
  summary?: string
  line?: string
  chip?: string
  text?: string
}

const requests: Logged[] = []
const reported = () => requests.length
const tmp = mkdtempSync(join(tmpdir(), "ichor-eta-compact-seen-"))
const harnessPath = join(tmp, "harness.tsx")
writeFileSync(harnessPath, `
import { useMemo } from "react"
import { createRoot } from "react-dom/client"
import { eta, usual } from "${REPO}/src/status.ts"
import { leaders, NOW, project, quests, tasks, titleOf } from "${REPO}/deploy/made-up.ts"
import { QuestCardView } from "${REPO}/src/web/game/board/quest-card.tsx"
import { QuestsView } from "${REPO}/src/web/game/board.tsx"
import { QuestLineView } from "${REPO}/src/web/game/chat/quest-line.tsx"
import { GodHead } from "${REPO}/src/web/game/chat/head.tsx"
import { etaSeenRef } from "${REPO}/src/web/eta-seen.ts"
import { counts } from "${REPO}/src/web/counts.ts"
import { questGlance } from "${REPO}/src/web/game/glance.ts"
import { formatEtaBrief } from "${REPO}/src/web/game/chat/helpers.ts"
import { useLiveStore } from "${REPO}/src/web/live.ts"

const owner = { id: "owner-compact", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
const storeState = useLiveStore.getState()
useLiveStore.setState({ me: owner, state: "open", snap: { ...storeState.snap, me: owner, state: "open", seen: false } })

const qA = quests.find(q => q.id === "q-working")!
const qATasks = tasks.filter(t => t.quest === qA.id)
const qB = { ...qA, id: "q-working-copy", n: 140, title: "Copy of weekly reading" }
const qBTasks = qATasks.map(t => ({ ...t, id: t.id + "-copy", quest: qB.id }))
const usualAll = usual(quests, tasks, project.id, { live: !!project.live })
const live = !!project.live
const leaderById = new Map(leaders.map(l => [l.id, l]))
const base = eta(qA, qATasks, usualAll, { now: NOW, live })
const other = eta(qB, qBTasks, usualAll, { now: NOW, live })
const offsets = [5, 15, 30, 60, 120, 240].map(m => m * 60_000)
const revOffset = offsets.find(o => {
  const e = eta(qA, qATasks, usualAll, { now: NOW + o, live })
  return !!(e?.known && e.short && base?.known && base.short && e.short !== base.short)
})
const revNow = NOW + (revOffset ?? 60 * 60_000)
const rev = eta(qA, qATasks, usualAll, { now: revNow, live })
const hero = qA.hero ? leaderById.get(qA.hero) : undefined
const fallback = questGlance(qA, {
  tasks: qATasks,
  project,
  leaders: hero ? [hero] : undefined,
  etaModel: usualAll.forecast?.model,
  now: NOW,
  guest: false,
}).eta
const entries: Record<string, { q: typeof qA; ts: typeof qATasks }> = {
  [qA.id]: { q: qA, ts: qATasks },
  [qB.id]: { q: qB, ts: qBTasks },
}
const allBoardQuests = [...quests, qB]
const boardCounts = counts({
  projects: [project],
  quests: [qA],
  tasks: qATasks,
  leaders,
  guest: false,
  owner: true,
  now: NOW,
})
const countScope = boardCounts.forProject(project.id)

class FakeObserver {
  static live = new Set<any>()
  cb: any
  targets = new Set<Element>()
  constructor(cb: any) {
    this.cb = cb
    FakeObserver.live.add(this)
  }
  observe(el: Element) { this.targets.add(el) }
  unobserve(el: Element) { this.targets.delete(el) }
  disconnect() {
    this.targets.clear()
    FakeObserver.live.delete(this)
  }
  takeRecords() { return [] }
  trigger(el: Element, visible: boolean) {
    if (!this.targets.has(el)) return
    this.cb([{ target: el, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }], this)
  }
  triggerAll(visible: boolean) {
    const list = [...this.targets].map(target => ({ target, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }))
    if (list.length) this.cb(list, this)
  }
  static trigger(el: Element, visible: boolean) {
    for (const observer of [...FakeObserver.live]) observer.trigger(el, visible)
  }
  static triggerAll(visible: boolean) {
    for (const observer of [...FakeObserver.live]) observer.triggerAll(visible)
  }
  static countFor(el: Element) {
    return [...FakeObserver.live].filter(observer => observer.targets.has(el)).length
  }
  static count() { return FakeObserver.live.size }
}
;(window as any).IntersectionObserver = FakeObserver
;(window as any).__io = FakeObserver
;(window as any).__meta = {
  questA: qA.id,
  questB: qB.id,
  now: NOW,
  baseTarget: base?.shortPresentation?.target,
  baseShort: base?.short,
  baseFull: base?.text,
  otherShort: other?.short,
  revNow,
  revShort: rev?.short,
  fallbackText: fallback ? formatEtaBrief(fallback) : undefined,
}

type Spec = {
  mode: "board" | "chat" | "aggregates" | "full"
  ids?: string[]
  guest?: boolean
  usual?: "full" | "empty" | "none"
  etaModel?: boolean
  now?: number
  full?: string
}

function Harness({ spec }: { spec: Spec }) {
  const usualMap = spec.usual === "none" ? undefined : spec.usual === "empty" ? {} : usualAll
  const now = spec.now ?? NOW
  const fullRef = useMemo(() => etaSeenRef(qA.id, "full", spec.full), [spec.full])
  if (spec.mode === "board") {
    return <div className="harness-board">
      {spec.ids!.map((id, i) => {
        const entry = entries[id]!
        return <QuestCardView
          key={i}
          q={entry.q}
          tasks={entry.ts}
          hero={entry.q.hero ? leaderById.get(entry.q.hero) : undefined}
          project={project}
          allQuests={allBoardQuests}
          usualMap={usualMap}
          titleOf={titleOf}
          owner={!spec.guest}
          full
          expandable
          tell={() => true}
          now={now}
        />
      })}
    </div>
  }
  if (spec.mode === "chat") {
    return <div className="harness-chat">
      {spec.ids!.map((id, i) => {
        const entry = entries[id]!
        return <QuestLineView
          key={i}
          q={entry.q}
          tasks={entry.ts}
          hero={entry.q.hero ? leaderById.get(entry.q.hero) : undefined}
          project={project}
          usualMap={usualMap}
          etaModel={spec.etaModel ? usualAll.forecast?.model : undefined}
          titleOf={titleOf}
          owner={!spec.guest}
          tell={() => true}
          now={now}
        />
      })}
    </div>
  }
  if (spec.mode === "full") {
    return <div className="harness-full"><span id="eta-full" ref={fullRef}>{spec.full}</span></div>
  }
  return <div className="harness-aggregates">
    <QuestsView
      quests={[qA]}
      allQuests={quests}
      tasks={tasks}
      leaders={leaders}
      servers={[]}
      project={project}
      notes={[]}
      suggestions={[]}
      counts={boardCounts}
      chosen=""
      guest={false}
      now={NOW}
      onHistory={() => {}}
      tell={() => true}
      renderCard={() => null}
    />
    <GodHead
      project={project}
      gods={[project]}
      quests={[qA]}
      tasks={qATasks}
      leaders={leaders}
      usualMap={usualAll}
      countsScope={countScope}
      thinking={[]}
      onBack={() => {}}
      onBoard={() => {}}
      now={NOW}
    />
  </div>
}

const root = createRoot(document.getElementById("app")!)
;(window as any).__render = (spec: Spec) => { root.render(<Harness spec={spec} />) }
`)

let server: Awaited<ReturnType<typeof serveModule>> | undefined
try {
  server = await serveModule({
    entry: harnessPath,
    title: "ETA Compact Seen",
    async fetch(req, url) {
      if (url.pathname !== "/eta/seen") return
      const body = JSON.parse(await req.text()) as Record<string, unknown>
      requests.push({
        quest: body.quest,
        form: body.form,
        text: body.text,
        keys: Object.keys(body),
        type: req.headers.get("content-type"),
        method: req.method,
      })
      return new Response(null, { status: 204 })
    },
  })

  await withPage({ viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        class FakeWebSocket {
          static OPEN = 1
          static CLOSED = 3
          readyState = 1
          onopen = null
          onclose = null
          onmessage = null
          onerror = null
          constructor(url) { this.url = url }
          send() {}
          close() { this.readyState = 3 }
        }
        Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket })
      `,
    })
    const fresh = async (): Promise<Meta> => {
      requests.length = 0
      await page.goto(server!.url)
      await page.waitFor("!!window.__render && !!window.__io && !!window.__meta", { label: "harness ready" })
      return await page.eval<Meta>("window.__meta")
    }
    const render = async (spec: Record<string, unknown>) => {
      await page.eval(`window.__render(${JSON.stringify(spec)})`)
    }
    const waitRequests = async (count: number, label: string) => {
      for (let i = 0; i < 250; i++) {
        if (requests.length >= count) return
        await Bun.sleep(10)
      }
      throw new Error(`${label}: expected ${count} /eta/seen requests, saw ${requests.length}: ${JSON.stringify(requests)}`)
    }
    const settle = () => Bun.sleep(90)

    // 1. Board: only visible rows submit, identical wording on two quests stays distinct, duplicate triggers race safely.
    {
      const meta = await fresh()
      need(meta.baseShort && meta.baseFull, `missing formatter promise in harness meta: ${JSON.stringify(meta)}`)
      need(meta.baseShort === meta.otherShort, `cloned quest must show identical short wording: ${meta.baseShort} vs ${meta.otherShort}`)
      await render({ mode: "board", ids: [meta.questA, meta.questB], usual: "full" })
      await page.waitFor(
        "document.querySelectorAll('.gb-row[data-quest]').length === 2 && document.querySelectorAll('.gb-row-eta').length === 2",
        { label: "two compact board rows" },
      )
      const displayed = await page.eval<string[]>(
        "(() => { window.__spans = [...document.querySelectorAll('.gb-row-eta')]; return window.__spans.map(el => el.textContent) })()",
      )
      need(displayed.length === 2 && displayed.every(text => text?.trim() === `· ${meta.baseShort}`), `board displayed wrong short wording: ${JSON.stringify(displayed)}`)
      await page.eval("window.__io.trigger(window.__spans[0], false)")
      await settle()
      need(reported() === 0, `hidden board row must not report: ${JSON.stringify(requests)}`)
      await page.eval("window.__io.trigger(window.__spans[0], true)")
      await waitRequests(1, "first visible board row")
      need(requests[0]?.quest === meta.questA && requests[0]?.form === "short" && requests[0]?.text === meta.baseShort,
        `first board observation wrong: ${JSON.stringify(requests[0])}`)
      need(JSON.stringify(requests[0]?.keys) === JSON.stringify(["quest", "form", "text"]) && requests[0]?.method === "POST"
        && requests[0]?.type?.includes("application/json"), `observation body must have exact fields and JSON type: ${JSON.stringify(requests[0])}`)
      await page.eval("window.__io.trigger(window.__spans[0], true); window.__io.trigger(window.__spans[0], true)")
      await settle()
      need(reported() === 1, `duplicate visible callback must not report again: ${JSON.stringify(requests)}`)
      await page.eval("window.__io.trigger(window.__spans[1], true); window.__io.trigger(window.__spans[1], true)")
      await waitRequests(2, "second visible board row")
      await settle()
      need(reported() === 2, `racing duplicate visibility must report once: ${JSON.stringify(requests)}`)
      need(requests[1]?.quest === meta.questB && requests[1]?.form === "short" && requests[1]?.text === meta.baseShort,
        `identical wording for another quest must report its own id: ${JSON.stringify(requests[1])}`)
    }

    // 2. Board row reuse and revision on the same DOM node.
    {
      const meta = await fresh()
      need(meta.revShort && meta.revShort !== meta.baseShort, `revision must change displayed short wording: ${meta.baseShort} -> ${meta.revShort}`)
      await render({ mode: "board", ids: [meta.questA], usual: "full" })
      await page.waitFor("!!document.querySelector('.gb-row-eta')", { label: "board row for reuse" })
      const first = await page.eval<string>("(() => { window.__node = document.querySelector('.gb-row-eta'); return window.__node.textContent })()")
      need(first?.trim() === `· ${meta.baseShort}`, `board reuse first text wrong: ${JSON.stringify(first)}`)
      await page.eval("window.__io.trigger(window.__node, true)")
      await waitRequests(1, "board reuse first quest")
      need(requests[0]?.quest === meta.questA && requests[0]?.text === meta.baseShort, `board reuse first observation wrong: ${JSON.stringify(requests[0])}`)

      await render({ mode: "board", ids: [meta.questB], usual: "full" })
      await page.waitFor(
        `document.querySelector('.gb-row')?.dataset.quest === ${JSON.stringify(meta.questB)} && document.querySelector('.gb-row-eta')?.textContent?.trim() === ${JSON.stringify(`· ${meta.otherShort}`)}`,
        { label: "board row reused for another quest" },
      )
      const reused = await page.eval<Rendered>(
        "({ same: document.querySelector('.gb-row-eta') === window.__node, observers: window.__io.countFor(window.__node) })",
      )
      need(reused.same === true, "board row reuse must keep the same numeric span node")
      need(reused.observers === 1, `reused board row must watch only the current observation: ${JSON.stringify(reused)}`)
      await page.eval("window.__io.trigger(window.__node, true)")
      await waitRequests(2, "reused board row for second quest")
      need(requests[1]?.quest === meta.questB && requests[1]?.form === "short" && requests[1]?.text === meta.otherShort,
        `reused board row reported wrong quest/text: ${JSON.stringify(requests[1])}`)

      await render({ mode: "board", ids: [meta.questA], usual: "full", now: meta.revNow })
      await page.waitFor(
        `document.querySelector('.gb-row')?.dataset.quest === ${JSON.stringify(meta.questA)} && document.querySelector('.gb-row-eta')?.textContent?.trim() === ${JSON.stringify(`· ${meta.revShort}`)}`,
        { label: "board row revised wording" },
      )
      const revised = await page.eval<Rendered>(
        "({ same: document.querySelector('.gb-row-eta') === window.__node, observers: window.__io.countFor(window.__node) })",
      )
      need(revised.same === true, "board revision must keep the numeric span node")
      need(revised.observers === 0, `completed board quest revision must not attach another observer: ${JSON.stringify(revised)}`)
      await page.eval("window.__io.trigger(window.__node, true)")
      await settle()
      need(reported() === 2, `completed board quest must not report a later revision: ${JSON.stringify(requests)}`)
    }

    // 3. Chat row reuse, revised wording as the first observation, and no later replacement.
    {
      const meta = await fresh()
      need(meta.revShort && meta.revShort !== meta.baseShort, `chat revision must change displayed short wording: ${meta.baseShort} -> ${meta.revShort}`)
      await render({ mode: "chat", ids: [meta.questA], usual: "full", now: meta.revNow })
      await page.waitFor(
        `document.querySelector('.gchat-qrow-main .gchat-qrow-eta')?.textContent === ${JSON.stringify(meta.revShort)}`,
        { label: "chat row revised eta" },
      )
      const first = await page.eval<string>("(() => { window.__chatNode = document.querySelector('.gchat-qrow-main .gchat-qrow-eta'); return window.__chatNode.textContent })()")
      need(first === meta.revShort, `chat row displayed wrong revised wording: ${JSON.stringify(first)} vs ${JSON.stringify(meta.revShort)}`)
      await page.eval("window.__io.trigger(window.__chatNode, true)")
      await waitRequests(1, "visible chat row")
      need(requests[0]?.quest === meta.questA && requests[0]?.form === "short" && requests[0]?.text === meta.revShort,
        `chat observation wrong: ${JSON.stringify(requests[0])}`)

      await render({ mode: "chat", ids: [meta.questB], usual: "full" })
      await page.waitFor(
        `document.querySelector('.gchat-qrow')?.dataset.quest === ${JSON.stringify(meta.questB)} && document.querySelector('.gchat-qrow-main .gchat-qrow-eta')?.textContent === ${JSON.stringify(meta.otherShort)}`,
        { label: "chat row reused for another quest" },
      )
      const reused = await page.eval<Rendered>(
        "({ same: document.querySelector('.gchat-qrow-main .gchat-qrow-eta') === window.__chatNode, observers: window.__io.countFor(window.__chatNode) })",
      )
      need(reused.same === true, "chat row reuse must keep the same numeric span node")
      need(reused.observers === 1, `reused chat row must watch only the current observation: ${JSON.stringify(reused)}`)
      await page.eval("window.__io.trigger(window.__chatNode, true)")
      await waitRequests(2, "reused chat row")
      need(requests[1]?.quest === meta.questB && requests[1]?.form === "short" && requests[1]?.text === meta.otherShort,
        `reused chat row reported wrong quest/text: ${JSON.stringify(requests[1])}`)

      await render({ mode: "chat", ids: [meta.questA], usual: "full" })
      await page.waitFor(
        `document.querySelector('.gchat-qrow')?.dataset.quest === ${JSON.stringify(meta.questA)} && document.querySelector('.gchat-qrow-main .gchat-qrow-eta')?.textContent === ${JSON.stringify(meta.baseShort)}`,
        { label: "chat row later revision wording" },
      )
      const revised = await page.eval<Rendered>(
        "({ same: document.querySelector('.gchat-qrow-main .gchat-qrow-eta') === window.__chatNode, observers: window.__io.countFor(window.__chatNode) })",
      )
      need(revised.same === true, "chat revision must keep the numeric span node")
      need(revised.observers === 0, `completed chat quest revision must not attach another observer: ${JSON.stringify(revised)}`)
      await page.eval("window.__io.trigger(window.__chatNode, true)")
      await settle()
      need(reported() === 2, `completed chat quest must not report a later revision: ${JSON.stringify(requests)}`)
    }

    // 4. Guest, unknown, synthesized fallback, and aggregate next-live text never create observations.
    {
      const meta = await fresh()
      await render({ mode: "board", ids: [meta.questA], usual: "full", guest: true })
      await page.waitFor("!!document.querySelector('.gb-row[data-guest]') && !document.querySelector('.gb-row-eta')", { label: "guest board without eta" })
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `guest board must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "chat", ids: [meta.questA], usual: "full", guest: true })
      await page.waitFor("!!document.querySelector('.gchat-qrow[data-guest]') && !document.querySelector('.gchat-qrow-main .gchat-qrow-eta')", { label: "guest chat without eta" })
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `guest chat must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "board", ids: [meta.questA], usual: "empty" })
      await page.waitFor("!!document.querySelector('.gb-row') && !document.querySelector('.gb-row-eta')", { label: "unknown board estimate" })
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `unknown board estimate must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "chat", ids: [meta.questA], usual: "empty" })
      await page.waitFor("!!document.querySelector('.gchat-qrow') && !document.querySelector('.gchat-qrow-main .gchat-qrow-eta')", { label: "unknown chat estimate" })
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `unknown chat estimate must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "chat", ids: [meta.questA], usual: "none", etaModel: true })
      await page.waitFor("!!document.querySelector('.gchat-qrow-main .gchat-qrow-eta')", { label: "fallback chat eta" })
      const fallback = await page.eval<string>("document.querySelector('.gchat-qrow-main .gchat-qrow-eta').textContent")
      need(!!meta.fallbackText && fallback === meta.fallbackText,
        `chat fallback wording mismatch: ${JSON.stringify(fallback)} vs ${JSON.stringify(meta.fallbackText)}`)
      need(await page.eval<number>("window.__io.count()") === 0, "synthesized fallback chat text must not attach an observer")
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `fallback chat text must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "aggregates", usual: "full" })
      await page.waitFor(
        "!!document.querySelector('.gb-summary-line') && !!document.querySelector('.gchat-head-line') && !!document.querySelector('.gchat-hud-chip[data-key=\"eta\"]')",
        { label: "aggregate next-live summaries" },
      )
      const aggregate = await page.eval<Rendered>(`({
        summary: document.querySelector('.gb-summary-line').textContent,
        line: document.querySelector('.gchat-head-line').textContent,
        chip: document.querySelector('.gchat-hud-chip[data-key="eta"]').textContent,
      })`)
      need(meta.baseTarget && meta.baseShort && aggregate.summary?.includes(meta.baseShort)
        && aggregate.summary.toLowerCase().match(/\b(live|done)\b/)?.[1] === meta.baseTarget,
        `board summary must use the shared short estimate and target: ${JSON.stringify(aggregate)}`)
      need(aggregate.line?.includes(`next live in ${meta.baseShort}`), `chat head must show aggregate next live: ${JSON.stringify(aggregate)}`)
      need(aggregate.chip?.includes(meta.baseShort ?? ""), `chat head chip must show aggregate next live: ${JSON.stringify(aggregate)}`)
      need(await page.eval<number>("window.__io.count()") === 0, "aggregate next-live summaries must not attach an observer")
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 0, `aggregate next-live summaries must not observe: ${JSON.stringify(requests)}`)
    }

    // 5. Compact short first, then the full promise for the same quest; invalid full text stays silent.
    {
      const meta = await fresh()
      await render({ mode: "board", ids: [meta.questA], usual: "full" })
      await page.waitFor("!!document.querySelector('.gb-row-eta')", { label: "compact row before full" })
      await page.eval("window.__io.trigger(document.querySelector('.gb-row-eta'), true)")
      await waitRequests(1, "compact before full")
      need(requests[0]?.quest === meta.questA && requests[0]?.form === "short" && requests[0]?.text === meta.baseShort,
        `compact-first observation wrong: ${JSON.stringify(requests[0])}`)

      await render({ mode: "full", full: "Too early to say" })
      await page.waitFor("!!document.querySelector('#eta-full')", { label: "invalid full node" })
      need(await page.eval<number>("window.__io.count()") === 0, "invalid full text must not attach an observer")
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 1, `invalid full text must not observe: ${JSON.stringify(requests)}`)

      await render({ mode: "full", full: meta.baseFull })
      await page.waitFor(`document.querySelector('#eta-full')?.textContent === ${JSON.stringify(meta.baseFull)}`, { label: "valid full node" })
      need(await page.eval<number>("window.__io.count()") === 0, "a later full promise for the same quest must not attach another observer")
      await page.eval("window.__io.triggerAll(true)")
      await settle()
      need(reported() === 1, `a later full promise must keep the first short observation: ${JSON.stringify(requests)}`)
    }
  })
  console.log("ETA compact board and chat observations passed (visible-only, reused rows, identical wording, revisions, exclusions, compact-first then full).")
} finally {
  server?.close()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
