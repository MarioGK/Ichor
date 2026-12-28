/**
 * Isolated browser scenario for Quest 126 delay explanations on the real owner quest page.
 * Renders QuestPageView + EtaLine with the real src/status.ts eta() formatter and real stylesheets
 * using local fixtures from ./eta-delay-fixtures.ts (delayCases()).
 *
 * Modes:
 *   bun deploy/tests/eta-delay-page.ts --capture=before   Record before-state PNGs & DOM without failing assertions
 *   bun deploy/tests/eta-delay-page.ts --capture=after    Record after-state PNGs & DOM without failing assertions
 *   bun deploy/tests/eta-delay-page.ts                    Assert wording, absences, exclusions, /eta/seen & layout
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { eta, type QuestEta, type Usual } from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import { findChromium, serveModule } from "../page-kit.ts"
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { delayCases } from "./eta-delay-fixtures.ts"

type CaptureMode = "before" | "after"
type Phase = "before" | "after"
type ViewerRole = "owner" | "guest" | "archived" | "member"

type RawCase = {
  id?: string
  key?: string
  name?: string
  label?: string
  kind?: string
  quest: Quest
  tasks: Task[]
  usualMap: Usual
  beforeAt: number
  afterAt: number
}

type DelayCase = {
  slug: string
  label: string
  searchText: string
  quest: Quest
  tasks: Task[]
  usualMap: Usual
  beforeAt: number
  afterAt: number
}

type ViewportSpec = {
  width: number
  height: number
  mobile: boolean
  label: string
}

type SeenRecord = {
  method: string
  contentType: string
  keys: string[]
  quest?: unknown
  form?: unknown
  text?: unknown
}

type RectBox = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

type DomReport = {
  innerWidth: number
  innerHeight: number
  docScrollWidth: number
  docScrollHeight: number
  scrollContainerOverflow: boolean
  scrollContainerWidth: number
  scrollContainerScrollWidth: number
  visibilityState: string
  hasEtaLine: boolean
  ariaLive: string | null
  dataKnown: string | null
  dataLonger: string | null
  mainText: string | null
  stepText: string | null
  longerText: string | null
  hasMark: boolean
  markText: string | null
  markVisible: boolean
  pageText: string
  etaRect: RectBox | null
  mainRect: RectBox | null
  stepRect: RectBox | null
  longerRect: RectBox | null
  markRect: RectBox | null
  clippedParts: string[]
}

const VIEWPORTS: readonly ViewportSpec[] = [
  { width: 360, height: 844, mobile: true, label: "360x844 touch" },
  { width: 390, height: 844, mobile: true, label: "390x844 touch" },
  { width: 1440, height: 900, mobile: false, label: "1440x900 desktop" },
]

const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice("--capture=".length)
if (captureArg !== undefined && captureArg !== "before" && captureArg !== "after") {
  throw new Error(`Invalid --capture value "${captureArg}". Use --capture=before or --capture=after.`)
}
const captureMode = captureArg as CaptureMode | undefined
const modeDir = captureMode ?? "assert"
const shotsRoot = resolve(process.env.SHOTS || join(homedir(), "ichor", "shots"), "eta-delay", modeDir)

const REPO = resolve(import.meta.dir, "../..")
const WEB = join(REPO, "src/web")

function slugify(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned || "case"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function assertCaseShape(raw: unknown, hint: string): RawCase {
  if (!isRecord(raw)) throw new Error(`delayCases() entry "${hint}" must be an object.`)
  const quest = raw.quest
  const tasks = raw.tasks
  const usualMap = raw.usualMap
  const beforeAt = raw.beforeAt
  const afterAt = raw.afterAt
  if (!isRecord(quest) || typeof quest.id !== "string") {
    throw new Error(`delayCases() entry "${hint}" is missing a valid quest object.`)
  }
  if (!Array.isArray(tasks)) {
    throw new Error(`delayCases() entry "${hint}" is missing a tasks array.`)
  }
  if (!isRecord(usualMap)) {
    throw new Error(`delayCases() entry "${hint}" is missing a usualMap object.`)
  }
  if (typeof beforeAt !== "number" || !Number.isFinite(beforeAt)) {
    throw new Error(`delayCases() entry "${hint}" is missing a finite beforeAt timestamp.`)
  }
  if (typeof afterAt !== "number" || !Number.isFinite(afterAt)) {
    throw new Error(`delayCases() entry "${hint}" is missing a finite afterAt timestamp.`)
  }
  return raw as unknown as RawCase
}

function loadCases(): DelayCase[] {
  const raw: unknown = delayCases()
  const entries: Array<[string, RawCase]> = []
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      const checked = assertCaseShape(item, `index ${index}`)
      const key = String(checked.id ?? checked.key ?? checked.name ?? checked.quest.id ?? `case-${index}`)
      entries.push([key, checked])
    })
  } else if (isRecord(raw)) {
    for (const [key, item] of Object.entries(raw)) {
      entries.push([key, assertCaseShape(item, key)])
    }
  } else {
    throw new Error("delayCases() must return an array or keyed object of cases.")
  }

  if (entries.length === 0) {
    throw new Error("delayCases() returned no cases.")
  }

  const seenSlugs = new Set<string>()
  return entries.map(([key, c], index) => {
    const label = String(c.label ?? c.name ?? key)
    let slug = slugify(key)
    if (seenSlugs.has(slug)) slug = `${slug}-${index}`
    seenSlugs.add(slug)
    const searchText = [key, c.id, c.key, c.name, c.label, c.kind, c.quest.id, c.quest.title]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map(v => v.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./-]+/g, " "))
      .join(" ")
      .toLowerCase()
    return {
      slug,
      label,
      searchText,
      quest: c.quest,
      tasks: c.tasks,
      usualMap: c.usualMap,
      beforeAt: c.beforeAt,
      afterAt: c.afterAt,
    }
  })
}

const isStaleOrAmbiguous = (c: DelayCase) =>
  /\b(stale|earlier|previous|old[-_\s]?(?:event|retry|angel)|ambig|multiple|mixed|competing|conflict)\b/.test(c.searchText)

const isUnexplained = (c: DelayCase) =>
  /\b(unexplained|unknown|missing|no[-_\s]?reason|without[-_\s]?reason|bare|plain|unproven)\b/.test(c.searchText)
  && !isStaleOrAmbiguous(c)

const isConfirmedAngel = (c: DelayCase) =>
  /\b(angel|judge|sent[-_\s]?back|review)\b/.test(c.searchText)
  && !isUnexplained(c)
  && !isStaleOrAmbiguous(c)

function pickRequiredCases(cases: DelayCase[]): {
  angel: DelayCase
  unexplained: DelayCase
  stale: DelayCase[]
  transitions: DelayCase[]
} {
  const angel = cases.find(isConfirmedAngel)
  const unexplained = cases.find(isUnexplained)
  const names = cases.map(c => `${c.slug} ("${c.label}")`).join(", ")
  if (!angel) {
    throw new Error(`delayCases() is missing a confirmed Angel retry case. Found: ${names}`)
  }
  if (!unexplained) {
    throw new Error(`delayCases() is missing an unexplained delay case. Found: ${names}`)
  }
  if (angel.slug === unexplained.slug) {
    throw new Error(`Confirmed Angel retry and unexplained delay matched the same case "${angel.slug}".`)
  }
  const stale = cases.filter(isStaleOrAmbiguous)
  return { angel, unexplained, stale, transitions: [angel, unexplained] }
}

/** Lossless JSON encoding preserving Map, Set, and Float64Array inside Forecast/EtaModel. */
function encodeFixtureJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Map) return { __t: "Map", v: Array.from(v.entries()) }
    if (v instanceof Set) return { __t: "Set", v: Array.from(v.values()) }
    if (v instanceof Float64Array) return { __t: "Float64Array", v: Array.from(v) }
    return v
  })
}

function expectedEta(c: DelayCase, phase: Phase, role: ViewerRole): QuestEta | undefined {
  const now = phase === "before" ? c.beforeAt : c.afterAt
  return eta(c.quest, c.tasks, c.usualMap, {
    now,
    live: Boolean(c.usualMap.live),
    guest: role === "guest",
    archived: role === "archived",
  })
}

function buildHarnessSource(): string {
  const styleImports = [
    join(WEB, "style.css"),
    join(WEB, "icons.css"),
    join(WEB, "effects.css"),
    join(WEB, "promises.css"),
    join(WEB, "change-count.css"),
    join(WEB, "game/kit.css"),
  ].map(p => `import ${JSON.stringify(p)}`).join("\n")

  const textCssImports = [
    ["agentCss", join(WEB, "agent.css")],
    ["questCss", join(WEB, "game/quest.css")],
    ["attributionCss", join(WEB, "game/quest/attribution.css")],
    ["fightCss", join(WEB, "game/fight.css")],
  ].map(([name, p]) => `import ${name} from ${JSON.stringify(p)} with { type: "text" }`).join("\n")

  return `
${styleImports}
${textCssImports}
import { createElement } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { QuestPageView } from ${JSON.stringify(join(WEB, "game/quest.tsx"))}
import { useLiveStore } from ${JSON.stringify(join(WEB, "live.ts"))}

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

function decodeFixtureJson(text) {
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 2 && "__t" in v && "v" in v) {
      if (v.__t === "Map") return new Map(v.v)
      if (v.__t === "Set") return new Set(v.v)
      if (v.__t === "Float64Array") return new Float64Array(v.v)
    }
    return v
  })
}

function makeProject(c, archived) {
  return {
    id: c.quest.project,
    name: c.quest.project ? "Workspace " + c.quest.project : "Fixture Workspace",
    url: "https://example.invalid/fixture.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    live: c.usualMap.live ? "https://example.invalid/health" : undefined,
    models: {
      god: "atelier/quill:high",
      leader: "atelier/quill:high",
      party: "atelier/spark:medium",
      judge: "atelier/quill:high",
      helper: "atelier/reed:low",
    },
    ...(archived ? { archived: c.beforeAt - 60_000 } : {}),
  }
}

function makeLeader(c) {
  if (!c.quest.hero) return undefined
  return {
    id: c.quest.hero,
    project: c.quest.project,
    name: "Guide",
    field: "Delivery",
    avatar: 1,
    xp: 0,
    level: 1,
    delivered: 0,
    memory: [],
    skills: [],
    at: c.beforeAt - 3_600_000,
  }
}

function makeViewer(role) {
  if (role === "guest") return { id: "guest-1", name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 }
  if (role === "member") return { id: "member-1", name: "Member", email: "member@example.invalid", role: "member", at: 1 }
  if (role === "archived") return { id: "owner-archived", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
  return { id: "owner-1", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
}

const app = document.getElementById("app")
const root = createRoot(app)
const params = new URLSearchParams(location.search)
const wantedSlug = params.get("case") || ""
const phase = params.get("phase") === "before" ? "before" : "after"
const role = params.get("role") || "owner"

const noopTell = () => true
const noop = () => {}

async function boot() {
  const res = await fetch("/cases.json", { cache: "no-store" })
  if (!res.ok) throw new Error("Failed to load /cases.json: " + res.status)
  const cases = decodeFixtureJson(await res.text())
  const active = cases.find(c => c.slug === wantedSlug) || cases[0]
  if (!active) throw new Error("No fixture case found for " + wantedSlug)

  const guest = role === "guest"
  const locked = role === "archived"
  const me = makeViewer(role)
  const project = makeProject(active, locked)
  const leader = makeLeader(active)
  const leaders = leader ? [leader] : []
  const now = phase === "before" ? active.beforeAt : active.afterAt
  const cur = useLiveStore.getState()
  useLiveStore.setState({
    me,
    state: "open",
    seen: true,
    project: [project],
    quest: [active.quest],
    task: active.tasks,
    leader: leaders,
    user: [me],
    snap: {
      ...cur.snap,
      me,
      state: "open",
      seen: true,
      project: [project],
      quest: [active.quest],
      task: active.tasks,
      leader: leaders,
      user: [me],
    },
  })

  flushSync(() => {
    root.render(createElement(
      "div",
      { style: { height: "100%", minWidth: 0 } },
      createElement("style", null, agentCss),
      createElement(QuestPageView, {
        q: active.quest,
        tasks: active.tasks,
        quests: [active.quest],
        allTasks: active.tasks,
        hero: leader,
        project,
        leaders,
        users: [me],
        media: [],
        me,
        usualMap: active.usualMap,
        guest,
        locked,
        backTo: "w/" + project.id + "/board",
        backLabel: "Back to the quest board",
        backShort: "Board",
        now,
        connected: true,
        tell: noopTell,
        onBack: noop,
        onGo: noop,
      }),
      createElement("style", null, questCss),
      createElement("style", null, attributionCss),
      createElement("style", null, fightCss),
    ))
  })

  const etaMain = document.querySelector(".eta-line-main")
  if (etaMain && typeof etaMain.scrollIntoView === "function") {
    etaMain.scrollIntoView({ block: "center", inline: "nearest" })
  }
  window.__etaDelayReady = {
    slug: active.slug,
    label: active.label,
    phase,
    role,
    now,
  }
}

boot().catch(err => {
  window.__etaDelayError = String(err && err.stack ? err.stack : err)
  console.error(err)
})
`
}

async function measureDom(page: PageHandle): Promise<DomReport> {
  return page.eval<DomReport>(`(() => {
    const rectOf = el => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return {
        left: Math.round(r.left * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
      }
    }
    const iw = window.innerWidth
    const ih = window.innerHeight
    const scroller = document.querySelector(".gq-scroll")
    const scW = scroller ? scroller.clientWidth : iw
    const scSW = scroller ? scroller.scrollWidth : document.documentElement.scrollWidth
    const line = document.querySelector(".eta-line")
    const main = line ? line.querySelector(".eta-line-main") : null
    const step = line ? line.querySelector(".eta-line-step") : null
    const longer = line ? line.querySelector(".eta-line-longer") : null
    const mark = line ? line.querySelector(".eta-line-mark") : null
    const longerSpan = longer ? [...longer.querySelectorAll("span")].find(s => !s.classList.contains("eta-line-mark")) : null

    const clippedParts = []
    const checkClip = (name, el) => {
      if (!el) return
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) clippedParts.push(name + ":zero-size")
      if (r.left < -1) clippedParts.push(name + ":left=" + Math.round(r.left))
      if (r.right > iw + 1) clippedParts.push(name + ":right=" + Math.round(r.right) + ">" + iw)
      if (el.scrollWidth > el.clientWidth + 1) {
        clippedParts.push(name + ":scroll=" + Math.round(el.scrollWidth) + ">" + Math.round(el.clientWidth))
      }
    }
    checkClip("eta-line", line)
    checkClip("eta-line-main", main)
    checkClip("eta-line-step", step)
    checkClip("eta-line-longer", longer)
    checkClip("eta-line-mark", mark)

    const markRect = rectOf(mark)
    const markStyle = mark ? getComputedStyle(mark) : null
    const markVisible = Boolean(
      mark &&
      markRect &&
      markRect.width > 0 &&
      markRect.height > 0 &&
      markStyle &&
      markStyle.display !== "none" &&
      markStyle.visibility !== "hidden" &&
      Number(markStyle.opacity) > 0
    )

    const pageRoot = document.querySelector(".gq-page")
    return {
      innerWidth: iw,
      innerHeight: ih,
      docScrollWidth: document.documentElement.scrollWidth,
      docScrollHeight: document.documentElement.scrollHeight,
      scrollContainerOverflow: scSW > scW + 1,
      scrollContainerWidth: scW,
      scrollContainerScrollWidth: scSW,
      visibilityState: document.visibilityState,
      hasEtaLine: Boolean(line),
      ariaLive: line ? line.getAttribute("aria-live") : null,
      dataKnown: line ? line.getAttribute("data-known") : null,
      dataLonger: line ? line.getAttribute("data-longer") : null,
      mainText: main ? (main.textContent ?? "").trim() : null,
      stepText: step ? (step.textContent ?? "").trim() : null,
      longerText: longerSpan ? (longerSpan.textContent ?? "").trim() : longer ? (longer.textContent ?? "").trim() : null,
      hasMark: Boolean(mark),
      markText: mark ? (mark.textContent ?? "").trim() : null,
      markVisible,
      pageText: pageRoot ? (pageRoot.textContent ?? "") : "",
      etaRect: rectOf(line),
      mainRect: rectOf(main),
      stepRect: rectOf(step),
      longerRect: rectOf(longer),
      markRect,
      clippedParts,
    }
  })()`)
}

function fmtRect(r: RectBox | null): string {
  if (!r) return "none"
  return `${r.width}x${r.height}@(${r.left},${r.top})`
}

function printObservation(
  engine: string,
  vp: ViewportSpec,
  c: DelayCase,
  phase: Phase,
  role: ViewerRole,
  dom: DomReport,
  shotPath?: string,
) {
  const parts = [
    `[${engine}] ${vp.width}x${vp.height} ${vp.mobile ? "touch" : "desktop"}`,
    `case=${c.slug} role=${role} phase=${phase}`,
    `doc=${dom.innerWidth}/${dom.docScrollWidth}px scroll=${dom.scrollContainerWidth}/${dom.scrollContainerScrollWidth}px`,
    `etaLine=${dom.hasEtaLine ? fmtRect(dom.etaRect) : "absent"}`,
    `main=${JSON.stringify(dom.mainText)}`,
    `step=${JSON.stringify(dom.stepText)}`,
    `longer=${JSON.stringify(dom.longerText)}`,
    `mark=${dom.hasMark ? (dom.markVisible ? JSON.stringify(dom.markText) : "hidden") : "absent"}@${fmtRect(dom.markRect)}`,
  ]
  if (dom.clippedParts.length > 0) parts.push(`clips=${dom.clippedParts.join(",")}`)
  if (shotPath) parts.push(`shot=${shotPath}`)
  console.log(parts.join(" | "))
}

async function openCase(
  page: PageHandle,
  baseUrl: string,
  vp: ViewportSpec,
  c: DelayCase,
  phase: Phase,
  role: ViewerRole,
  nonce: string,
): Promise<DomReport> {
  const url = `${baseUrl}/?case=${encodeURIComponent(c.slug)}&phase=${phase}&role=${role}&w=${vp.width}&n=${encodeURIComponent(nonce)}`
  await page.setViewport(vp.width, vp.height, "dark", false, vp.mobile)
  await page.clearErrors()
  await page.eval("window.__etaDelayReady = undefined; window.__etaDelayError = undefined").catch(() => {})
  await page.navigate(url)
  await page.waitFor("Boolean(window.__etaDelayReady || window.__etaDelayError)", `${c.slug} (${phase}, ${role}, ${vp.width}px)`)
  const err = await page.eval<string | undefined>("window.__etaDelayError")
  if (err) throw new Error(`Harness failed for ${c.slug} (${phase}, ${role}): ${err}`)
  await page.waitFor(
    `innerWidth === ${vp.width} && document.readyState === "complete"`,
    `layout width ${vp.width}px`,
    8_000,
  )
  await Bun.sleep(150)
  return measureDom(page)
}

async function saveShot(page: PageHandle, filename: string): Promise<string | undefined> {
  const buf = page.screenshot
    ? await page.screenshot()
    : page.picture
      ? await page.picture()
      : undefined
  if (!buf) return undefined
  mkdirSync(shotsRoot, { recursive: true })
  const full = join(shotsRoot, filename)
  await Bun.write(full, buf)
  return full
}

function assertLayout(tag: string, vp: ViewportSpec, dom: DomReport) {
  assert.ok(
    dom.docScrollWidth <= vp.width + 1,
    `${tag}: horizontal document overflow (${dom.docScrollWidth}px > ${vp.width}px)`,
  )
  assert.ok(
    !dom.scrollContainerOverflow,
    `${tag}: .gq-scroll horizontal overflow (${dom.scrollContainerScrollWidth}px > ${dom.scrollContainerWidth}px)`,
  )
  assert.deepEqual(dom.clippedParts, [], `${tag}: clipped or out-of-viewport ETA element(s): ${dom.clippedParts.join(", ")}`)
}

function assertExactEtaDom(tag: string, expected: QuestEta, dom: DomReport) {
  assert.equal(dom.hasEtaLine, true, `${tag}: expected .eta-line to render`)
  assert.equal(dom.ariaLive, null, `${tag}: .eta-line must not set aria-live`)
  assert.equal(dom.dataKnown, expected.known ? "true" : "false", `${tag}: data-known mismatch`)
  assert.equal(dom.mainText, expected.text, `${tag}: .eta-line-main text mismatch`)
  assert.ok(!expected.text.includes("%"), `${tag}: eta().text must not contain %`)
  if (expected.stepText) {
    assert.equal(dom.stepText, expected.stepText, `${tag}: .eta-line-step text mismatch`)
    assert.ok(!expected.stepText.includes("%"), `${tag}: eta().stepText must not contain %`)
  } else {
    assert.equal(dom.stepText, null, `${tag}: unexpected .eta-line-step`)
  }
  if (expected.longer) {
    assert.equal(dom.dataLonger, "true", `${tag}: expected data-longer="true"`)
    assert.equal(dom.longerText, expected.longer, `${tag}: .eta-line-longer text mismatch`)
    assert.equal(dom.hasMark, true, `${tag}: expected .eta-line-mark beside longer reason`)
    assert.equal(dom.markVisible, true, `${tag}: .eta-line-mark must be visible`)
    assert.equal(dom.markText, "!", `${tag}: .eta-line-mark must carry the non-colour "!" cue`)
  } else {
    assert.equal(dom.dataLonger, null, `${tag}: unexpected data-longer attribute`)
    assert.equal(dom.longerText, null, `${tag}: unexpected .eta-line-longer text "${dom.longerText}"`)
    assert.equal(dom.hasMark, false, `${tag}: unexpected .eta-line-mark without a proven reason`)
  }
}

function assertNoDelayLeak(tag: string, dom: DomReport) {
  assert.equal(dom.dataLonger, null, `${tag}: must not set data-longer`)
  assert.equal(dom.longerText, null, `${tag}: must not render .eta-line-longer`)
  assert.equal(dom.hasMark, false, `${tag}: must not render .eta-line-mark`)
  assert.ok(!/Takes longer/i.test(dom.mainText ?? ""), `${tag}: main estimate must not include a delay reason`)
}

function checkPageErrors(tag: string, errors: string[]) {
  assert.deepEqual(errors, [], `${tag}: page errors: ${errors.join(" | ")}`)
}

async function runEngine(
  engine: "chromium" | "webkit",
  page: PageHandle,
  baseUrl: string,
  cases: DelayCase[],
  picked: ReturnType<typeof pickRequiredCases>,
  seenRequests: SeenRecord[],
) {
  let seq = 0
  const nextNonce = () => `${engine}-${++seq}`

  const captureSet = new Set<DelayCase>(picked.transitions)
  for (const stale of picked.stale) captureSet.add(stale)

  // 1. Capture & verify required transitions (and any stale/ambiguous cases) across 360, 390, and 1440 px.
  for (const vp of VIEWPORTS) {
    for (const c of captureSet) {
      for (const phase of ["before", "after"] as const) {
        const tag = `${engine} ${vp.width}x${vp.height} ${c.slug} ${phase}`
        seenRequests.length = 0
        const dom = await openCase(page, baseUrl, vp, c, phase, "owner", nextNonce())
        const errors = await page.takeErrors()
        const shouldSaveShot = picked.transitions.includes(c) || phase === "after"
        const shotPath = shouldSaveShot
          ? await saveShot(page, `${engine}-${c.slug}-${phase}-${vp.width}.png`)
          : undefined
        printObservation(engine, vp, c, phase, "owner", dom, shotPath)

        if (!captureMode) {
          checkPageErrors(tag, errors)
          assertLayout(tag, vp, dom)
          const est = expectedEta(c, phase, "owner")
          assert.ok(est !== undefined, `${tag}: expected eta() result for owner`)
          assertExactEtaDom(tag, est, dom)

          if (c.slug === picked.angel.slug && phase === "after") {
            assert.equal(est.known, true, `${tag}: confirmed Angel retry must produce a known estimate`)
            assert.ok(est.longer, `${tag}: confirmed Angel retry must include a longer reason`)
            assert.match(
              est.longer,
              /^Takes longer\b.*\bAngel requested a fix\b/i,
              `${tag}: expected confirmed Angel wording, got "${est.longer}"`,
            )
            assert.doesNotMatch(
              est.longer,
              /the Angel found something|takes more time than usual/i,
              `${tag}: old vague wording must not appear ("${est.longer}")`,
            )
          } else if (c.slug === picked.unexplained.slug && phase === "after") {
            const beforeEst = expectedEta(c, "before", "owner")
            assert.ok(beforeEst !== undefined, `${tag}: expected beforeAt eta() result`)
            assert.equal(est.known, true, `${tag}: unexplained delay must still display revised estimate`)
            assert.equal(est.longer, undefined, `${tag}: unexplained delay must not invent a reason (got "${est.longer}")`)
            assertNoDelayLeak(tag, dom)
            assert.ok(
              est.high > beforeEst.high || est.middle > beforeEst.middle || est.text !== beforeEst.text,
              `${tag}: unexplained delay fixture must increase estimate from beforeAt (${beforeEst.text} -> ${est.text})`,
            )
          } else if (picked.stale.includes(c) && phase === "after") {
            assert.equal(est.known, true, `${tag}: stale/ambiguous case must still display revised estimate`)
            assert.equal(est.longer, undefined, `${tag}: stale/ambiguous case must suppress attribution (got "${est.longer}")`)
            assertNoDelayLeak(tag, dom)
          }
        }
      }
    }
  }

  // 2. Also verify any additional cases returned by delayCases() on 390px and 1440px.
  const extras = cases.filter(c => !captureSet.has(c))
  for (const c of extras) {
    for (const vp of [VIEWPORTS[1]!, VIEWPORTS[2]!]) {
      for (const phase of ["before", "after"] as const) {
        const tag = `${engine} ${vp.width}x${vp.height} ${c.slug} ${phase}`
        const dom = await openCase(page, baseUrl, vp, c, phase, "owner", nextNonce())
        const errors = await page.takeErrors()
        printObservation(engine, vp, c, phase, "owner", dom)
        if (!captureMode) {
          checkPageErrors(tag, errors)
          assertLayout(tag, vp, dom)
          const est = expectedEta(c, phase, "owner")
          assert.ok(est !== undefined, `${tag}: expected eta() result for owner`)
          assertExactEtaDom(tag, est, dom)
        }
      }
    }
  }

  // 3. Verify access exclusions and owner /eta/seen authorization on 390x844 phone touch.
  const phoneVp = VIEWPORTS[1]!
  const probeCase = picked.angel
  const ownerAfterEst = expectedEta(probeCase, "after", "owner")
  if (!captureMode) {
    assert.ok(ownerAfterEst !== undefined, `${engine}: owner estimate missing for access checks`)
  }

  for (const role of ["guest", "archived", "member"] as const) {
    const tag = `${engine} ${phoneVp.width}x${phoneVp.height} ${probeCase.slug} after role=${role}`
    seenRequests.length = 0
    const dom = await openCase(page, baseUrl, phoneVp, probeCase, "after", role, nextNonce())
    await Bun.sleep(250)
    const errors = await page.takeErrors()
    printObservation(engine, phoneVp, probeCase, "after", role, dom)

    if (!captureMode && ownerAfterEst) {
      checkPageErrors(tag, errors)
      assertLayout(tag, phoneVp, dom)
      assert.equal(seenRequests.length, 0, `${tag}: non-owner/excluded view must not POST /eta/seen (got ${seenRequests.length})`)
      if (role === "guest" || role === "archived") {
        assert.equal(dom.hasEtaLine, false, `${tag}: ${role} view must not render .eta-line`)
        assert.ok(!dom.pageText.includes(ownerAfterEst.text), `${tag}: ${role} leaked full estimate text`)
        if (ownerAfterEst.longer) {
          assert.ok(!dom.pageText.includes(ownerAfterEst.longer), `${tag}: ${role} leaked delay reason`)
        }
        const questProse = `${probeCase.quest.title ?? ""} ${probeCase.quest.wish ?? ""}`
        if (ownerAfterEst.short && !questProse.includes(ownerAfterEst.short)) {
          assert.ok(!dom.pageText.includes(ownerAfterEst.short), `${tag}: ${role} leaked short estimate text`)
        }
      }
    }
  }

  // Owner presentation acknowledges only the numeric text via /eta/seen (never the delay reason).
  {
    const tag = `${engine} ${phoneVp.width}x${phoneVp.height} ${probeCase.slug} after role=owner /eta/seen`
    seenRequests.length = 0
    const dom = await openCase(page, baseUrl, phoneVp, probeCase, "after", "owner", nextNonce())
    const errors = await page.takeErrors()
    if (ownerAfterEst?.presentation) {
      const end = Date.now() + 2_500
      while (seenRequests.length === 0 && Date.now() < end) await Bun.sleep(50)
    }
    console.log(`[${engine}] ${tag} | visibility=${dom.visibilityState} | seenRequests=${JSON.stringify(seenRequests)}`)
    if (!captureMode && ownerAfterEst) {
      checkPageErrors(tag, errors)
      if (ownerAfterEst.presentation && dom.visibilityState === "visible") {
        assert.equal(seenRequests.length, 1, `${tag}: expected exactly 1 POST /eta/seen for visible owner estimate`)
        const rec = seenRequests[0]!
        assert.equal(rec.method, "POST", `${tag}: /eta/seen method must be POST`)
        assert.equal(rec.contentType, "application/json", `${tag}: /eta/seen content-type must be application/json`)
        assert.deepEqual(rec.keys.slice().sort(), ["form", "quest", "text"], `${tag}: /eta/seen must not include extra fields`)
        assert.equal(rec.quest, ownerAfterEst.presentation.quest, `${tag}: /eta/seen quest mismatch`)
        assert.equal(rec.form, "full", `${tag}: /eta/seen form must be "full"`)
        assert.equal(rec.text, ownerAfterEst.text, `${tag}: /eta/seen text must equal exact eta().text`)
      }
    }
  }
}

const chromeBin = findChromium()
const webkitBin = findWebKit().bin
if (!chromeBin) console.log("Chromium absent: Chromium checks skipped.")
if (!webkitBin) console.log("WebKit absent: WebKit checks skipped.")
if (!chromeBin && !webkitBin) {
  console.log("No browser available: eta-delay page scenario skipped.")
  process.exit(0)
}

const cases = loadCases()
const picked = pickRequiredCases(cases)
console.log(
  `eta-delay-page (${captureMode ? `capture=${captureMode}` : "assert"}): ` +
  `cases=${cases.length} angel=${picked.angel.slug} unexplained=${picked.unexplained.slug} ` +
  `stale=${picked.stale.map(c => c.slug).join(",") || "none"} shots=${shotsRoot}`,
)

const encodedCases = encodeFixtureJson(cases)
const workDir = mkdtempSync(join(tmpdir(), "ichor-eta-delay-page-"))
const harnessPath = join(workDir, "harness.tsx")
writeFileSync(harnessPath, buildHarnessSource())

const seenRequests: SeenRecord[] = []
let server: Awaited<ReturnType<typeof serveModule>> | undefined

try {
  server = await serveModule({
    entry: harnessPath,
    title: "ETA Delay Page Scenario",
    bodyHtml: '<div id="app"></div>',
    async fetch(req, url) {
      if (url.pathname === "/cases.json") {
        return new Response(encodedCases, {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        })
      }
      if (url.pathname === "/eta/seen" && req.method === "POST") {
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(await req.text()) as Record<string, unknown> } catch {}
        seenRequests.push({
          method: req.method,
          contentType: req.headers.get("content-type") ?? "",
          keys: Object.keys(body),
          quest: body.quest,
          form: body.form,
          text: body.text,
        })
        return new Response(null, { status: 204 })
      }
    },
  })

  const engines: Array<["chromium" | "webkit", string]> = []
  if (chromeBin) engines.push(["chromium", chromeBin])
  if (webkitBin) engines.push(["webkit", webkitBin])

  for (const [engine, bin] of engines) {
    const profileDir = mkdtempSync(join(tmpdir(), `ichor-eta-delay-${engine}-`))
    const browser = engine === "chromium"
      ? await ChromiumBrowser.launch(bin, profileDir)
      : await WebKitBrowser.launch(bin)
    try {
      const page = await browser.newPage({ ignoreHttpErrors: true })
      try {
        await runEngine(engine, page, server.url, cases, picked, seenRequests)
        console.log(`ok   ${engine} (${captureMode ? `capture=${captureMode}` : "assert"})`)
      } finally {
        await page.close().catch(() => {})
      }
    } finally {
      await browser.close().catch(() => {})
      rmSync(profileDir, { recursive: true, force: true })
    }
  }

  console.log(
    captureMode
      ? `eta-delay-page capture=${captureMode} finished: shots saved under ${shotsRoot}`
      : "eta-delay-page checks passed: confirmed Angel retry, unexplained delay, stale suppression, access exclusions, /eta/seen and layout verified.",
  )
} finally {
  server?.close()
  rmSync(workDir, { recursive: true, force: true })
}
